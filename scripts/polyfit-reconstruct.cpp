#include <CGAL/Exact_predicates_inexact_constructions_kernel.h>
#include <CGAL/GLPK_mixed_integer_program_traits.h>
#include <CGAL/IO/read_points.h>
#include <CGAL/Polygonal_surface_reconstruction.h>
#include <CGAL/Shape_detection/Region_growing/Point_set.h>
#include <CGAL/Shape_detection/Region_growing/Region_growing.h>
#include <CGAL/Surface_mesh.h>
#include <CGAL/boost/graph/iterator.h>
#include <CGAL/property_map.h>

#include <boost/tuple/tuple.hpp>
#include <boost/range/irange.hpp>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

using Kernel = CGAL::Exact_predicates_inexact_constructions_kernel;
using Point = Kernel::Point_3;
using Vector = Kernel::Vector_3;
using Point_with_normal_and_plane = boost::tuple<Point, Vector, int>;
using Point_vector = std::vector<Point_with_normal_and_plane>;
using Point_map =
    CGAL::Nth_of_tuple_property_map<0, Point_with_normal_and_plane>;
using Normal_map =
    CGAL::Nth_of_tuple_property_map<1, Point_with_normal_and_plane>;
using Plane_index_map =
    CGAL::Nth_of_tuple_property_map<2, Point_with_normal_and_plane>;
using Region_point_map = CGAL::Compose_property_map<
    CGAL::Random_access_property_map<Point_vector>,
    Point_map>;
using Region_normal_map = CGAL::Compose_property_map<
    CGAL::Random_access_property_map<Point_vector>,
    Normal_map>;
using Region_type =
    CGAL::Shape_detection::Point_set::Least_squares_plane_fit_region<
        Kernel,
        std::size_t,
        Region_point_map,
        Region_normal_map>;
using Neighbor_query =
    CGAL::Shape_detection::Point_set::Sphere_neighbor_query<
        Kernel,
        std::size_t,
        Region_point_map>;
using Region_growing =
    CGAL::Shape_detection::Region_growing<Neighbor_query, Region_type>;
using Polyfit = CGAL::Polygonal_surface_reconstruction<Kernel>;
using Surface_mesh = CGAL::Surface_mesh<Point>;
using Mip_solver = CGAL::GLPK_mixed_integer_program_traits<double>;
constexpr std::size_t MAXIMUM_DETECTED_PLANES = 80;

struct Arguments {
  std::string input_path;
  std::string output_path;
  double distance_tolerance;
  std::size_t maximum_faces;
  double complexity_weight;
};

Arguments parse_arguments(int argc, char** argv) {
  if (argc != 6) {
    throw std::runtime_error(
        "Usage: polyfit-reconstruct INPUT.ply OUTPUT.json "
        "DISTANCE_TOLERANCE MAX_FACES COMPLEXITY_WEIGHT");
  }
  Arguments arguments{
      argv[1],
      argv[2],
      std::stod(argv[3]),
      static_cast<std::size_t>(std::stoull(argv[4])),
      std::stod(argv[5]),
  };
  if (!(arguments.distance_tolerance > 0.0) ||
      !std::isfinite(arguments.distance_tolerance)) {
    throw std::runtime_error("distance_tolerance must be finite and positive.");
  }
  if (!(arguments.complexity_weight >= 0.0) ||
      !(arguments.complexity_weight <= 0.95) ||
      !std::isfinite(arguments.complexity_weight)) {
    throw std::runtime_error(
        "complexity_weight must be between 0 and 0.95.");
  }
  return arguments;
}

std::vector<double> complexity_attempts(
    double requested,
    std::size_t maximum_faces) {
  if (maximum_faces == 0) {
    return {requested};
  }
  std::vector<double> values;
  constexpr std::size_t attempt_count = 13;
  for (std::size_t index = 0; index < attempt_count; ++index) {
    const double fraction =
        static_cast<double>(index) / static_cast<double>(attempt_count - 1);
    values.push_back(requested + (0.95 - requested) * fraction);
  }
  return values;
}

void write_json(
    const Arguments& arguments,
    const Point_vector& points,
    std::size_t plane_count,
    std::size_t detected_point_count,
    double plane_coverage,
    const Surface_mesh& model,
    double selected_complexity,
    std::size_t attempt_count) {
  std::ofstream output(arguments.output_path);
  if (!output) {
    throw std::runtime_error(
        "Could not open the PolyFit output JSON file.");
  }
  output << std::setprecision(17);

  std::map<std::size_t, std::size_t> vertex_indices;
  output << "{\"vertices\":[";
  bool first_vertex = true;
  std::size_t next_index = 0;
  for (const auto vertex : model.vertices()) {
    if (!first_vertex) {
      output << ',';
    }
    first_vertex = false;
    vertex_indices.emplace(vertex.idx(), next_index++);
    const Point& point = model.point(vertex);
    output << '[' << CGAL::to_double(point.x()) << ','
           << CGAL::to_double(point.y()) << ','
           << CGAL::to_double(point.z()) << ']';
  }

  output << "],\"faces\":[";
  bool first_face = true;
  for (const auto face : model.faces()) {
    if (!first_face) {
      output << ',';
    }
    first_face = false;
    output << '[';
    bool first_index = true;
    for (const auto vertex :
         CGAL::vertices_around_face(model.halfedge(face), model)) {
      if (!first_index) {
        output << ',';
      }
      first_index = false;
      output << vertex_indices.at(vertex.idx());
    }
    output << ']';
  }
  output << "],\"statistics\":{"
         << "\"inputPointCount\":" << points.size() << ','
         << "\"detectedPlaneCount\":" << plane_count << ','
         << "\"detectedPointCount\":" << detected_point_count << ','
         << "\"planeCoverage\":" << plane_coverage << ','
         << "\"vertexCount\":" << model.number_of_vertices() << ','
         << "\"faceCount\":" << model.number_of_faces() << ','
         << "\"complexityWeight\":" << selected_complexity << ','
         << "\"optimizationAttempts\":" << attempt_count
         << "}}";
  if (!output) {
    throw std::runtime_error("Could not write the PolyFit output JSON.");
  }
}

int main(int argc, char** argv) {
  try {
    const Arguments arguments = parse_arguments(argc, argv);
    Point_vector points;
    if (!CGAL::IO::read_points(
            arguments.input_path,
            std::back_inserter(points),
            CGAL::parameters::point_map(Point_map()).normal_map(Normal_map()))) {
      throw std::runtime_error(
          "CGAL could not read the prepared point cloud and normals.");
    }
    if (points.size() < 30) {
      throw std::runtime_error(
          "PolyFit requires at least 30 prepared cloud points.");
    }
    std::cerr
        << "CADGROUND_PROGRESS {\"phase\":\"input-read\","
        << "\"preparedPointCount\":" << points.size() << "}\n"
        << std::flush;

    double minimum_x = std::numeric_limits<double>::max();
    double minimum_y = std::numeric_limits<double>::max();
    double minimum_z = std::numeric_limits<double>::max();
    double maximum_x = std::numeric_limits<double>::lowest();
    double maximum_y = std::numeric_limits<double>::lowest();
    double maximum_z = std::numeric_limits<double>::lowest();
    for (const auto& item : points) {
      const Point& point = item.get<0>();
      const double x = CGAL::to_double(point.x());
      const double y = CGAL::to_double(point.y());
      const double z = CGAL::to_double(point.z());
      minimum_x = std::min(minimum_x, x);
      minimum_y = std::min(minimum_y, y);
      minimum_z = std::min(minimum_z, z);
      maximum_x = std::max(maximum_x, x);
      maximum_y = std::max(maximum_y, y);
      maximum_z = std::max(maximum_z, z);
    }
    const double diagonal = std::hypot(
        maximum_x - minimum_x,
        maximum_y - minimum_y,
        maximum_z - minimum_z);
    const double estimated_spacing =
        diagonal / std::sqrt(static_cast<double>(points.size()));
    const double neighbor_radius = std::max(
        arguments.distance_tolerance * 2.0,
        estimated_spacing * 2.0);
    const std::size_t minimum_region_size =
        std::max<std::size_t>(
            20,
            std::min<std::size_t>(500, points.size() / 200));
    Region_point_map region_point_map(
        CGAL::make_random_access_property_map(points));
    Region_normal_map region_normal_map(
        CGAL::make_random_access_property_map(points));
    const auto point_indices = boost::irange<std::size_t>(0, points.size());
    Neighbor_query neighbor_query(
        point_indices,
        CGAL::parameters::sphere_radius(neighbor_radius)
            .point_map(region_point_map));
    Region_type region_type(
        CGAL::parameters::maximum_distance(arguments.distance_tolerance)
            .maximum_angle(25.0)
            .minimum_region_size(minimum_region_size)
            .point_map(region_point_map)
            .normal_map(region_normal_map));
    Region_growing region_growing(
        point_indices,
        neighbor_query,
        region_type);
    std::vector<Region_growing::Primitive_and_region> planes;
    region_growing.detect(std::back_inserter(planes));
    if (planes.size() < 4) {
      throw std::runtime_error(
          "PolyFit detected fewer than four supported planes. "
          "Increase distance_tolerance or choose a planar object region.");
    }
    std::size_t detected_point_count = 0;
    for (const auto& plane : planes) {
      detected_point_count += plane.second.size();
    }
    const double plane_coverage =
        static_cast<double>(detected_point_count) /
        static_cast<double>(points.size());
    std::cerr
        << "CADGROUND_PROGRESS {\"phase\":\"plane-detection-complete\","
        << "\"preparedPointCount\":" << points.size() << ','
        << "\"detectedPlaneCount\":" << planes.size() << ','
        << "\"detectedPointCount\":" << detected_point_count << ','
        << "\"planeCoverage\":" << plane_coverage << "}\n"
        << std::flush;
    if (plane_coverage < 0.8) {
      throw std::runtime_error(
          "PolyFit plane detection covered only " +
          std::to_string(detected_point_count) + " of " +
          std::to_string(points.size()) +
          " prepared points. Increase distance_tolerance or choose a "
          "cleaner planar region.");
    }
    if (planes.size() > MAXIMUM_DETECTED_PLANES) {
      throw std::runtime_error(
          "PolyFit detected " + std::to_string(planes.size()) +
          " plane regions, exceeding the safe limit of " +
          std::to_string(MAXIMUM_DETECTED_PLANES) +
          ". Tighten the region, increase distance_tolerance, or use "
          "another reconstruction method.");
    }
    for (std::size_t index = 0; index < points.size(); ++index) {
      points[index].get<2>() =
          static_cast<int>(get(region_growing.region_map(), index));
    }

    Polyfit algorithm(points, Point_map(), Normal_map(), Plane_index_map());
    Surface_mesh selected_model;
    std::size_t smallest_face_count =
        std::numeric_limits<std::size_t>::max();
    double selected_complexity = arguments.complexity_weight;
    std::size_t attempts_used = 0;
    bool satisfied = false;
    const auto attempts = complexity_attempts(
        arguments.complexity_weight,
        arguments.maximum_faces);
    for (const double complexity : attempts) {
      const double remainder = 1.0 - complexity;
      const double fitting_weight = remainder * 0.75;
      const double coverage_weight = remainder * 0.25;
      Surface_mesh model;
      ++attempts_used;
      std::cerr
          << "CADGROUND_PROGRESS {\"phase\":\"optimization-attempt\","
          << "\"attempt\":" << attempts_used << ','
          << "\"complexityWeight\":" << complexity << "}\n"
          << std::flush;
      if (!algorithm.reconstruct<Mip_solver>(
              model,
              fitting_weight,
              coverage_weight,
              complexity)) {
        throw std::runtime_error(
            "CGAL PolyFit optimization failed: " + algorithm.error_message());
      }
      if (model.is_empty()) {
        std::cerr
            << "CADGROUND_PROGRESS {\"phase\":\"optimization-empty\","
            << "\"attempt\":" << attempts_used << "}\n"
            << std::flush;
        continue;
      }
      const std::size_t face_count = model.number_of_faces();
      std::cerr
          << "CADGROUND_PROGRESS {\"phase\":\"optimization-result\","
          << "\"attempt\":" << attempts_used << ','
          << "\"faceCount\":" << face_count << "}\n"
          << std::flush;
      if (face_count < smallest_face_count) {
        smallest_face_count = face_count;
      }
      if (arguments.maximum_faces == 0 ||
          face_count <= arguments.maximum_faces) {
        selected_model = model;
        selected_complexity = complexity;
        satisfied = true;
        break;
      }
    }
    if (!satisfied) {
      if (smallest_face_count ==
          std::numeric_limits<std::size_t>::max()) {
        throw std::runtime_error(
            "CGAL PolyFit returned an empty mesh for every complexity weight.");
      }
      throw std::runtime_error(
          "PolyFit could not satisfy max_faces=" +
          std::to_string(arguments.maximum_faces) +
          "; its simplest reconstruction had " +
          std::to_string(smallest_face_count) + " faces.");
    }
    if (selected_model.is_empty()) {
      throw std::runtime_error("CGAL PolyFit returned an empty mesh.");
    }

    write_json(
        arguments,
        points,
        planes.size(),
        detected_point_count,
        plane_coverage,
        selected_model,
        selected_complexity,
        attempts_used);
    std::cerr
        << "CADGROUND_PROGRESS {\"phase\":\"mesh-written\","
        << "\"vertexCount\":" << selected_model.number_of_vertices() << ','
        << "\"faceCount\":" << selected_model.number_of_faces() << "}\n"
        << std::flush;
    return EXIT_SUCCESS;
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return EXIT_FAILURE;
  }
}
