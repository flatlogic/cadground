import { resolve, parse } from "node:path";
import {
  convertPointCloud,
  getConversionCapabilities,
  PointCloudConversionError,
} from "../src/conversion/convertPointCloud";

interface CliOptions {
  input?: string;
  output?: string;
  maxPreviewPoints?: number;
  localizePreview: boolean;
  pdalPath?: string | null;
  json: boolean;
  capabilities: boolean;
  help: boolean;
}

const usage = `
CADground point-cloud converter

Usage:
  npm run convert:cloud -- <input> [options]
  npm run convert:cloud -- --capabilities

Options:
  -o, --output <directory>       Output bundle directory
  --max-preview-points <count>   E57 display-preview limit (default: 1000000)
  --keep-coordinates             Do not localize large source coordinates
  --pdal <path>                  Explicit PDAL executable
  --no-pdal                      Disable PDAL discovery
  --json                         Print the result as JSON
  --capabilities                 Report available conversion backends
  -h, --help                     Show this help

The output bundle always contains the authoritative source bytes and a
manifest.json. PCD/PLY/GLB are passed through, E57 uses a sampled display PLY,
and LAS/LAZ uses a full-point COPC hierarchy built by PDAL. RealWorks projects
are preserved and require an explicit export from Trimble RealWorks.
`.trim();

const requiredValue = (args: string[], index: number, option: string): string => {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} requires a value.`);
  }
  return value;
};

const parseArguments = (args: string[]): CliOptions => {
  const options: CliOptions = {
    localizePreview: true,
    json: false,
    capabilities: false,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "-h" || argument === "--help") {
      options.help = true;
    } else if (argument === "--capabilities") {
      options.capabilities = true;
    } else if (argument === "--json") {
      options.json = true;
    } else if (argument === "--keep-coordinates") {
      options.localizePreview = false;
    } else if (argument === "--no-pdal") {
      options.pdalPath = null;
    } else if (argument === "-o" || argument === "--output") {
      options.output = requiredValue(args, index, argument);
      index += 1;
    } else if (argument === "--max-preview-points") {
      options.maxPreviewPoints = Number(
        requiredValue(args, index, argument),
      );
      index += 1;
    } else if (argument === "--pdal") {
      options.pdalPath = requiredValue(args, index, argument);
      index += 1;
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    } else if (!options.input) {
      options.input = argument;
    } else {
      throw new Error("Provide exactly one point-cloud input.");
    }
  }
  return options;
};

const defaultOutputDirectory = (input: string): string => {
  const stem =
    parse(input).name
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "point-cloud";
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return resolve("artifacts", "conversions", `${stem}-${timestamp}`);
};

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
  } else if (options.capabilities) {
    console.log(
      JSON.stringify(
        await getConversionCapabilities(options.pdalPath),
        null,
        2,
      ),
    );
  } else {
    if (!options.input) {
      throw new Error(`A point-cloud input is required.\n\n${usage}`);
    }
    const inputPath = resolve(options.input);
    const result = await convertPointCloud({
      inputPath,
      outputDirectory: options.output
        ? resolve(options.output)
        : defaultOutputDirectory(inputPath),
      maxPreviewPoints: options.maxPreviewPoints,
      localizePreview: options.localizePreview,
      pdalPath: options.pdalPath,
      onProgress: options.json
        ? undefined
        : (message) => console.error(`[convert] ${message}`),
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Bundle:   ${result.outputDirectory}`);
      console.log(`Manifest: ${result.manifestPath}`);
      if (result.previewPath) {
        console.log(`Preview:  ${result.previewPath}`);
      } else {
        console.log("Preview:  unavailable; source preserved");
      }
      for (const warning of result.manifest.warnings) {
        console.warn(`Warning:  ${warning}`);
      }
    }
  }
} catch (error) {
  if (error instanceof PointCloudConversionError) {
    console.error(error.message);
    console.error(`Preserved bundle: ${error.result.outputDirectory}`);
    console.error(`Failure manifest: ${error.result.manifestPath}`);
  } else {
    console.error(
      error instanceof Error ? error.message : "Point-cloud conversion failed.",
    );
  }
  process.exitCode = 1;
}
