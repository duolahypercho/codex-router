# Provider icon sources

The tray bundles provider marks discovered through each provider's official
site metadata on 2026-07-22. Monochrome favicon artwork is stored as
white-on-transparent so it remains legible on the Island's black bezel; Kimi's
blue accent and DeepSeek's original blue mark are preserved.

| Provider | Official site | Asset source |
| --- | --- | --- |
| OpenAI | https://openai.com/ | https://www.google.com/s2/favicons?domain=openai.com&sz=128 |
| xAI | https://x.ai/ | https://x.ai/icon.png |
| Kimi | https://www.kimi.com/ | https://www.kimi.com/favicon-dark.ico |
| DeepSeek | https://www.deepseek.com/ | https://www.deepseek.com/favicon.ico |
| Anthropic | https://www.anthropic.com/ | https://cdn.prod.website-files.com/67ce28cfec624e2b733f8a52/681d52619fec35886a7f1a70_favicon.png |
| Command Code | https://commandcode.ai/ | https://commandcode.ai/apple-touch-icon.png |
| GitHub Copilot | https://github.com/features/copilot | https://github.com/primer/octicons/blob/main/icons/copilot-24.svg (MIT) |
| Chutes | https://chutes.ai/ | Inline SVG mark from the official site header |
| OpenCode Free | https://opencode.ai/brand | Monochrome adaptation of the official OpenCode mark |
| Kilo Free | https://kilo.ai/open | https://github.com/Kilo-Org/kilocode/blob/main/packages/kilo-vscode/assets/icons/kilo-dark.svg (Apache-2.0 repository asset) |
| Z.AI (GLM) | https://z.ai/ | https://www.google.com/s2/favicons?domain=z.ai&sz=128 |
| Qwen | https://qwen.ai/ | https://www.google.com/s2/favicons?domain=qwen.ai&sz=128 |
| Ollama | https://ollama.com/ | https://www.google.com/s2/favicons?domain=ollama.com&sz=128 |
| Rapid-MLX | https://rapidmlx.com/ | [Rapid-MLX Mac app mark](https://github.com/raullenchai/Rapid-MLX/blob/main/apps/rapid-mac/Sources/Rapid/Resources/Assets.xcassets/RapidLogo.imageset/RapidLogo.png) |
| Cline | https://cline.bot/ | https://www.google.com/s2/favicons?domain=cline.bot&sz=128 |
| MiniMax | https://www.minimax.io/ | https://www.google.com/s2/favicons?domain=minimax.io&sz=128 |
| Meta AI | https://www.meta.ai/ | https://www.google.com/s2/favicons?domain=meta.ai&sz=128 |
| Venice | https://venice.ai/ | https://venice.ai/apple-touch-icon.png |
| Nous Research | https://nousresearch.com/ | https://nousresearch.com/apple-touch-icon.png |
| OpenRouter | https://openrouter.ai/ | https://openrouter.ai/favicon/glyph.png |
| NanoGPT | https://nano-gpt.com/ | https://nano-gpt.com/favicon.ico (same official diamond mark as https://nano-gpt.com/logo.png) |
| Google Cloud Vertex AI | https://cloud.google.com/vertex-ai/ | https://www.google.com/s2/favicons?domain=cloud.google.com&sz=128 (Google mark, bundled as `google.svg`) |
| StepFun | https://www.stepfun.com/ | https://www.stepfun.com/step_favicon.svg |
| AI/ML API | https://aimlapi.com/ | Official hexagon mark from the AI/ML API app (`sidebar-logo.svg`) |

The Z.AI, Qwen, Ollama, Cline, MiniMax, and Meta AI marks were fetched on
2026-08-15. The Venice, Nous Research, and OpenRouter marks were fetched on
2026-08-23 and stored as the same monochrome white-on-transparent adaptation
the other single-color marks use, because all three ship dark artwork that
would be invisible against the Island's black bezel. The opencode-go routes reuse the OpenCode Free mark rather than
shipping a duplicate asset. The NanoGPT mark was fetched on 2026-08-29 and is
bundled losslessly from the official favicon. The StepFun mark was fetched on
2026-09-22 and is the official favicon unmodified: it already ships
white-on-transparent, and both regional platforms (`stepfun-api`,
`stepfun-api-cn`) share the one asset. `custom` deliberately ships no mark at all: it is a
container for whatever endpoints an operator puts in it, and its models come
from different vendors, so any single logo would misattribute the rest.

The marks remain trademarks of their respective owners.
