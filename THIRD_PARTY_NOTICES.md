# Third-party notices

The repository license applies to CADground-owned material; see [NOTICE](NOTICE) for the project copyright and attribution to Optelos and Flatlogic. Keep the following credits and upstream terms with the corresponding files.

| Material | Source and terms |
| --- | --- |
| Roof inspection, Mario Lyubenov (theFlyingAnt) | Textured drone scan, CC BY 4.0. [Attribution, source and license](scenes/25_public_scans/drone-roof-inspection/LICENSE.txt) |
| Scaniverse room, Scaniverse | Colored room scan, CC BY-SA 4.0. [Attribution, source and license](scenes/14_scaniverse_room/LICENSE.txt) |
| Transmission tower 22, Optelos | Permission for CADground examples. The optional survey package includes the Optelos notice. [Example-use terms](scenes/26_optelos_demos/NOTICE.txt) |
| Inter variable font | SIL Open Font License. [Copyright and full license](src/design-system/assets/Inter-LICENSE.txt) |
| Codex model catalog | Derived from OpenAI Codex releases 0.153.4, 0.162.0 and 0.177.4, with CADground-specific model configuration. [Provenance and modifications](src/codex/models.README.md) · [Apache 2.0](third-party/openai-codex/LICENSE) · [Upstream NOTICE](third-party/openai-codex/NOTICE) |

The gallery previews depict the corresponding licensed scenes. The README screenshot, first-measurement video, reference picture and measurement result use the Roof inspection scan and retain its CC BY 4.0 attribution above. The roof and room are distributed with their attribution notices. The generated sphere and gabled-building geometry are test fixtures.

Node packages are acquired during `npm ci` using the versions and integrity hashes in `package-lock.json`. Each package retains its own license. In particular, `replicad-opencascadejs` declares LGPL-2.1-only and includes its license. `web-ifc` supplies the IFC parser and WebAssembly binaries under MPL-2.0. Optional native reconstruction tools also retain their upstream terms.

Optional external harnesses retain their own terms. The separately installed Claude ACP connector and its Anthropic runtime are not included in CADground's dependencies or application package. See [optional Claude setup](README.md#using-claude-special-treatment-included); CADground's GPL does not relicense those independently installed tools.
