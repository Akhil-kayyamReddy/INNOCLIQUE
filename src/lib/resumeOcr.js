import { execFile } from 'node:child_process';
import { extractText as pdfText, getDocumentProxy } from 'unpdf';
import { extractText, tidy } from './extract.js';
import { badRequest, HttpError } from './util.js';

const maxScans = 6;
let active = 0;

// Check raster size before invoking the decoder. Images are résumé-only.
export function imageKind(bytes) {
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) {
    if (bytes.length < 33 || bytes.toString('ascii',12,16) !== 'IHDR') throw badRequest('Invalid PNG.');
    return dimensions('png',bytes.readUInt32BE(16),bytes.readUInt32BE(20));
  }
  if (bytes[0]!==0xff || bytes[1]!==0xd8) return null;
  // JPEG segment lengths include their own two bytes. Stop before scan data.
  let i=2;
  while (i+8<bytes.length && bytes[i]===0xff) {
    while (bytes[i]===0xff) i++;
    const marker=bytes[i++];
    if (i+7>bytes.length || marker===0xda || marker===0xd9) break;
    const size=bytes.readUInt16BE(i);
    if (size<2 || i+size>bytes.length) break;
    if ([0xc0,0xc1,0xc2].includes(marker) && size>=8) {
      return dimensions('jpeg',bytes.readUInt16BE(i+5),bytes.readUInt16BE(i+3));
    }
    i+=size;
  }
  throw badRequest('Use a valid JPEG or PNG scan.');
}

function dimensions(kind,width,height) {
  if (!width || !height || width>9000 || height>9000 || width*height>16000000)
    throw badRequest('Resize the scan to at most 16 megapixels and 9,000 pixels per side.');
  return kind;
}

// Fixed commands, no shell, no file paths or candidate data in arguments.
// Pass the minimum environment needed by Poppler and Tesseract, never API keys.
function run(program,args,input,limit,deadline) {
  const env={OMP_THREAD_LIMIT:'1'};
  for (const name of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TESSDATA_PREFIX','FONTCONFIG_PATH','LANG']) {
    if (process.env[name]) env[name]=process.env[name];
  }
  const remaining=deadline-Date.now();
  if (remaining<=0) throw badRequest('OCR timed out. Try a shorter PDF or a clearer scan.');
  return new Promise((resolve,reject)=>{
    const child=execFile(program,args,{env,windowsHide:true,encoding:'buffer',maxBuffer:limit,
      timeout:Math.min(12000,remaining),killSignal:'SIGKILL'},(error,out)=>{
      if (!error) return resolve(out);
      if (error.code==='ENOENT') return reject(new HttpError(503,'Local OCR is unavailable. Install Poppler and Tesseract or upload a searchable PDF.'));
      reject(badRequest('Could not read the scan. Use a clearer image or searchable PDF.'));
    });
    child.stdin.on('error',()=>{}); // An early decoder exit is reported above.
    child.stdin.end(input);
  });
}

async function recognize(bytes, pages, indexes, pdf) {
  if (indexes.length>maxScans) throw badRequest('Use at most six scanned pages per résumé or upload a searchable PDF.');
  if (active>=2) throw new HttpError(429,'OCR is busy. Please retry shortly.');
  active++;
  const deadline=Date.now()+30000;
  let ocrPages=0;
  try {
    for (const i of indexes) {
      const page=String(i+1);
      const image=pdf ? await run('pdftocairo',['-png','-singlefile','-scale-to','2200','-f',page,'-l',page,'-','-'],
        bytes,16*1024*1024,deadline) : bytes;
      const raw=await run('tesseract',['stdin','stdout','-l','eng','--psm','6'],image,512*1024,deadline);
      const recognized=tidy(raw.toString('utf8'));
      // Preserve reliable embedded text on pages with only a logo or signature.
      if (recognized.length>pages[i].length && (recognized.match(/\p{L}/gu)||[]).length>=5) {
        pages[i]=recognized;
        ocrPages++;
      }
    }
    return {text:tidy(pages.join('\n')),ocrPages};
  } finally { active--; }
}

export async function readResume(bytes,kind) {
  if (kind==='png' || kind==='jpeg') return recognize(bytes,[''],[0],false);
  if (kind!=='pdf') return {text:await extractText(bytes,kind),ocrPages:0};
  let pdf, pages;
  try {
    pdf=await getDocumentProxy(new Uint8Array(bytes),{verbosity:0});
    if (pdf.numPages>50) throw badRequest('Choose a résumé with at most 50 pages.');
    const result=await pdfText(pdf,{mergePages:false});
    pages=result.text.map(tidy);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badRequest('We could not read that file. Check that it opens on your computer and try again.');
  } finally { await pdf?.loadingTask.destroy(); }
  const hasImages=/\/Subtype\s*\/Image\b/.test(bytes.toString('latin1'));
  const indexes=[];
  pages.forEach((text,i)=>{
    if (!text || (hasImages && text.length<80)) indexes.push(i);
  });
  if (!indexes.length) return {text:tidy(pages.join('\n')),ocrPages:0};
  return recognize(bytes,pages,indexes,true);
}
