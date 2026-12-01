# Changelog

## 0.0.3

- Fix local encrypted endpoints reporting `Provider is not configured` in a parent Pi session after a child sharing its model runtime exits. No credential migration is needed.

## 0.0.2

- Use the GitHub README as the package README on npm.
- Add left/right shortcuts for common context-window sizes in the model editor.
- Explain where context windows and output limits come from in the English and Chinese guides.

## 0.0.1

First public release of Pi Model Setup.

- Add compatible OpenAI Chat Completions, Responses, and Anthropic Messages endpoints with `/model-setup`.
- Batch-import models with upstream metadata, local presets, and Pi catalog references; review models with incomplete settings before saving.
- Store credentials locally, with DPAPI protection for the Windows vault key and private key files on Linux/macOS.
- Support custom non-secret headers, alternate discovery paths and listing formats, Anthropic Bearer authentication, and optional token pricing.
- Provide English and Simplified Chinese interfaces and guides, with automated tests and npm release workflows.
