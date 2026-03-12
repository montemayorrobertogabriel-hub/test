from pathlib import Path
from PyPDF2 import PdfReader

pdf = Path(r"c:\Users\IZUMI\Downloads\Bounded-Context-Comprehensive-Domain-Analysis-1-Domain-2-6.pdf")
base = Path(r"c:\Users\IZUMI\Downloads\sc-events-cdk\.tmp")
base.mkdir(parents=True, exist_ok=True)

reader = PdfReader(str(pdf))
texts = []
for page in reader.pages:
    txt = page.extract_text() or ''
    texts.append(txt)

out = base / "Domain-Analysis-1-Domain-2-6.txt"
out.write_text("\n\n".join(texts), encoding='utf-8')
print(out)
