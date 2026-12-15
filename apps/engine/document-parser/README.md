# Document parser

This local compatibility runner processes one page or slide per invocation. It writes a PNG preview, extracted text, a manifest, and content-addressed media to a new directory. PDF rendering uses Poppler. Image-only pages get English OCR. For PPTX, the parser reads slide order and relationships from the archive and builds a temporary one-slide deck for LibreOffice. Keynote support uses LibreOffice’s importer and can normalize media during conversion.

From the repository root, build the parser image and run the rendering suite with networking
disabled. The suite uses the web upload PDF, an image-only PDF for OCR, and a single-slide
Keynote document saved with Apple's Basic White theme and exported to PPTX. It checks the
extracted text, extraction method, page count and PNG preview for each format independently.

```sh
docker build -t cw-document-parser apps/engine/document-parser
docker run --rm --network none --memory 1g \
  -v "$PWD:/workspace:ro" -w /workspace/apps/engine/document-parser \
  --entrypoint python3 cw-document-parser -B -m unittest discover -v
```

For the standard-library PPTX range test alone, run `python3 -B -m unittest test_presentation`
from this directory.

A local input uses `python3 parser.py path/to/deck.pptx 1 output-directory`. To exercise remote PDF, PPTX or packaged Keynote reads, set `DOCUMENT_SOURCE_URL` to a trusted, signed HTTPS object URL and pass `--r2-object --etag '"object-etag"' --size BYTES`. Each range request checks the ETag and content range. The filename argument supplies the format in this mode.

The checked limits are a 16 MiB remote index read, an 8 MiB XML part and a 256 MiB slide rendering budget. Large embedded objects exceeding the local extraction limit produce a partial result. For packaged Keynote sources, the reader rebuilds a bounded input from ranges, reserving space for every index before copying media. If media must be omitted, the resulting page is marked partial. For ranged PDFs, the reader resolves the requested page through the cross-reference table or stream and stages just that page for Poppler. The PDF regression recovers page two beyond a sparse 64-bit offset and measures bytes read. With `DOCUMENT_PARSER_ENABLED=true`, the engine invokes the same parser through DocumentParserDO. It pins reads to the source ETag and streams derived bytes into the private version prefix in R2.
