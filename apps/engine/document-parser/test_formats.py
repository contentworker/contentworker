"""Render real documents with the tools installed in the parser image."""
from pathlib import Path
import tempfile
import unittest
import zipfile

from parser import process
from range_source import RangeSource

FIXTURES = Path(__file__).resolve().parent / "fixtures"
WEB_FIXTURE = Path(__file__).resolve().parents[2] / "web/e2e/fixtures/document-ingestion.pdf"
SLIDE_TEXT = "Document ingestion sample"


class FormatCompatibility(unittest.TestCase):
    def assert_render(self, source, expected, method):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            dest = root / "result"
            result = process(source, 1, dest, root)
            self.assertEqual(result["status"], "complete", result["warnings"])
            self.assertEqual(result["pages"], 1)
            self.assertEqual(result["text"].split(), expected.split())
            self.assertEqual(result["textMethod"], method)
            self.assertEqual((dest / result["preview"]).read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

    def test_pdf(self):
        self.assert_render(WEB_FIXTURE, "DAM integration fixture", "native")

    def test_scanned_pdf(self):
        self.assert_render(FIXTURES / "scanned.pdf", "Scanned document sample", "ocr")

    def test_pptx(self):
        self.assert_render(FIXTURES / "one-slide.pptx", SLIDE_TEXT, "native")

    def test_keynote(self):
        self.assert_render(FIXTURES / "one-slide.key", SLIDE_TEXT, "native")

    def test_keynote_over_sparse_zip64_ranges(self):
        source = FIXTURES / "one-slide.key"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            # Copy the real Keynote package to the end of a sparse ZIP64 object. ZIP metadata
            # contains absolute 64-bit offsets, as it would after a large embedded movie.
            with (root / "sparse.key").open("w+b") as sparse:
                sparse.seek(1_000_000_000_000 - 1024 * 1024)
                with zipfile.ZipFile(source) as original, zipfile.ZipFile(sparse, "w") as deck:
                    for entry in original.infolist():
                        deck.writestr(entry.filename, original.read(entry))
                size = sparse.tell()
                transferred = 0
                def fetch(start, end):
                    nonlocal transferred
                    transferred += end - start
                    sparse.seek(start)
                    return sparse.read(end - start)
                result = process(Path("source.key"), 1, root / "result", root,
                                 RangeSource(size, fetch))
                self.assertEqual(result["status"], "complete")
                self.assertEqual(result["pages"], 1)
                self.assertEqual(SLIDE_TEXT.split(), result["text"].split())
                self.assertLess(transferred, 32 * 1024 * 1024)
