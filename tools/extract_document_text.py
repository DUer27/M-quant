#!/usr/bin/env python3
"""Extract searchable text from office containers used by Quant Engineer.

This helper intentionally keeps the common OOXML formats dependency-light. XLS/XLSX
and PPTX are handled when their optional Python readers are installed; OOXML XML is
used as a fallback for XLSX/PPTX. Legacy .doc files are normally handled by antiword.
"""
from __future__ import annotations

import html
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET


def clean(value: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


def xml_text(data: bytes) -> str:
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return ""
    return " ".join(text.strip() for text in root.itertext() if text and text.strip())


def extract_docx(path: Path) -> str:
    with zipfile.ZipFile(path) as archive:
        return clean(xml_text(archive.read("word/document.xml")))


def extract_xlsx_xml(path: Path) -> str:
    with zipfile.ZipFile(path) as archive:
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
            shared = [clean(" ".join(t.text or "" for t in item.iter() if t.tag.endswith("}t"))) for item in root]
        values = []
        for name in sorted(n for n in archive.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")):
            root = ET.fromstring(archive.read(name))
            for cell in root.iter():
                if not cell.tag.endswith("}c"):
                    continue
                value = next((child.text for child in cell if child.tag.endswith("}v") and child.text is not None), None)
                if value is None:
                    inline = next((child for child in cell if child.tag.endswith("}is")), None)
                    value = " ".join(t.text or "" for t in inline.iter() if t.tag.endswith("}t")) if inline is not None else None
                if value is not None and cell.attrib.get("t") == "s":
                    try:
                        value = shared[int(value)]
                    except (ValueError, IndexError):
                        pass
                if value:
                    values.append(str(value))
        return clean(" ".join(values))


def extract_xls(path: Path) -> str:
    import xlrd  # optional but present in the validated server environment
    book = xlrd.open_workbook(path, on_demand=True)
    values = []
    for sheet in book.sheets():
        for row in sheet.get_rows():
            values.extend(str(cell.value) for cell in row if cell.value not in (None, ""))
    return clean(" ".join(values))


def extract_pptx_xml(path: Path) -> str:
    with zipfile.ZipFile(path) as archive:
        values = []
        for name in sorted(n for n in archive.namelist() if n.startswith("ppt/slides/slide") and n.endswith(".xml")):
            root = ET.fromstring(archive.read(name))
            values.extend(t.text or "" for t in root.iter() if t.tag.endswith("}t"))
        return clean(" ".join(values))


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: extract_document_text.py FILE", file=sys.stderr)
        return 2
    path = Path(sys.argv[1])
    ext = path.suffix.lower()
    try:
        if ext == ".docx": text = extract_docx(path)
        elif ext == ".xlsx": text = extract_xlsx_xml(path)
        elif ext == ".xls": text = extract_xls(path)
        elif ext == ".pptx": text = extract_pptx_xml(path)
        else: text = ""
    except Exception as exc:
        print(f"document extraction failed: {exc}", file=sys.stderr)
        return 1
    if text:
        print(text)
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
