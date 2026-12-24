import { spawnSync } from 'node:child_process';
import { makePdf } from './fixtures.js';

// Render fictional text, then embed only pixels into the scanned PDF.
// The optional second page has real text to exercise mixed documents.
export function scanFixture(lines, format='pdf', mixed=false) {
  const args=[format==='png'?'-png':'-jpeg','-singlefile','-r','180','-','-'];
  const rendered=spawnSync('pdftocairo',args,{input:makePdf(lines),windowsHide:true,maxBuffer:8000000});
  if (rendered.status!==0) throw new Error('Install Poppler (pdftocairo) for the OCR fixtures.');
  if (format!=='pdf') return rendered.stdout;
  const pixels=rendered.stdout.toString('latin1');
  const page='q 612 0 0 792 0 0 cm /Photo Do Q';
  const native='BT /F1 12 Tf 72 720 Td (PostgreSQL database operations) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [3 0 R ${mixed?'6 0 R':''}] /Count ${mixed?2:1} >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Photo 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 1530 /Height 1980 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`
  ];
  if (mixed) objects.push(
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 8 0 R >> >> /Contents 7 0 R >>',
    `<< /Length ${native.length} >>\nstream\n${native}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out='%PDF-1.4\n';
  const offsets=[];
  objects.forEach((obj,i)=>{offsets.push(out.length);out+=`${i+1} 0 obj\n${obj}\nendobj\n`;});
  const xref=out.length;
  out+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  for(const offset of offsets) out+=String(offset).padStart(10,'0')+' 00000 n \n';
  return Buffer.from(out+`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,'latin1');
}
