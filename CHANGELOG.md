# Changelog

## 0.0.1

First public release of Pi Model Setup.

- Add compatible OpenAI Chat Completions, Responses, and Anthropic Messages endpoints with `/model-setup`.
- Batch-import models with upstream metadata, local presets, and Pi catalog references; review models with incomplete settings before saving.
- Store credentials locally, with DPAPI protection for the Windows vault key and private key files on Linux/macOS. Preserve existing endpoint IDs and vault data from development builds.
- Support custom non-secret headers, alternate discovery paths and listing formats, Anthropic Bearer authentication, and optional token pricing.
- Provide English and Simplified Chinese interfaces and guides, with automated tests and npm release workflows.
