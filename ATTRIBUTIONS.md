# Pocket Reader Third-Party Attributions

## Narration

- ONNX Runtime Web by Microsoft, MIT. Pocket Reader uses its WebAssembly and
  WebGPU inference runtimes. https://onnxruntime.ai/docs/
- SentencePiece by Google, Apache-2.0. Pocket Reader uses a JavaScript/WASM build
  for tokenization. https://github.com/google/sentencepiece
- Pocket TTS by Kyutai, CC BY 4.0. Pocket Reader distributes modified ONNX and
  ORT exports with INT8 quantization, FP16 variants, and a fused four-frame
  decoder. Some graphs build on KevinAHM's CC BY 4.0 ONNX export.
  https://huggingface.co/kyutai/pocket-tts
  https://huggingface.co/KevinAHM/pocket-tts-onnx
- Kyutai's English 2026-10 voice embeddings, CC BY 4.0. Pocket Reader converts
  them to precompiled voice state files.
  https://huggingface.co/kyutai/pocket-tts/tree/main/languages/english_2026-10/embeddings
  https://huggingface.co/kyutai/tts-voices

| Voice | Recording credit |
| --- | --- |
| Alba | Alba MacKenna, casual reference |
| Mary | CSTR VCTK Corpus, speaker p333 |
| Eve | CSTR VCTK Corpus, speaker p361 |
| Charles | CSTR VCTK Corpus, speaker p254 |
| George | CSTR VCTK Corpus, speaker p315 |
| Paul | CSTR VCTK Corpus, speaker p259 |

CSTR VCTK Corpus by Junichi Yamagishi, Christophe Veaux, and Kirsten MacDonald,
University of Edinburgh, CC BY 4.0. Kyutai enhanced the VCTK recordings.
https://datashare.ed.ac.uk/handle/10283/3443

CC BY 4.0 license: https://creativecommons.org/licenses/by/4.0/

## Interface

- Svelte by the Svelte contributors, MIT. The frontend includes the Svelte
  runtime. Full license: assets/licenses/SVELTE.txt
- Lucide by Lucide contributors, ISC. Feather-derived icons by Cole Bemis,
  MIT. Full licenses: assets/icons/LICENSE-LUCIDE.txt
  https://lucide.dev/license
- Literata by the Literata Project Authors, SIL Open Font License 1.1. Full
  license: assets/fonts/LICENSE-LITERATA.txt
  https://github.com/googlefonts/literata
- Achievement icons by Lorc, Delapouite, and Game-Icons.net contributors,
  CC BY 3.0. https://game-icons.net/
  https://creativecommons.org/licenses/by/3.0/
- Capacitor by Ionic and contributors, MIT. Used in the native wrappers.
  https://github.com/ionic-team/capacitor

## Backend

Direct dependencies are listed in backend/requirements.txt.

| Component | License | Project |
| --- | --- | --- |
| FastAPI | MIT | https://github.com/fastapi/fastapi |
| Uvicorn | BSD-3-Clause | https://github.com/encode/uvicorn |
| python-multipart | Apache-2.0 | https://github.com/Kludex/python-multipart |
| Pydantic | MIT | https://github.com/pydantic/pydantic |
| pypdfium2 and PDFium | Apache-2.0 or BSD-3-Clause for pypdfium2, BSD-style terms for PDFium and its bundled components | https://github.com/pypdfium2-team/pypdfium2 |
| python-docx | MIT | https://github.com/python-openxml/python-docx |
| beautifulsoup4 | MIT | https://www.crummy.com/software/BeautifulSoup/ |
| lxml | BSD-3-Clause | https://lxml.de/ |
| pywebpush | MPL-2.0 | https://github.com/web-push-libs/pywebpush |
| HTTPX | BSD-3-Clause | https://github.com/encode/httpx |
| aiosqlite | MIT | https://github.com/omnilib/aiosqlite |

## Catalog and stories

Discover uses the Anthronomicon catalog by Chris (Alpharius67 / Fluffarius).
https://alpharius6769.github.io/hmofa-story-index/

Fetched stories, user imports, catalog listings, and the PDFs distributed
with the backend remain the property of their respective rights holders.
