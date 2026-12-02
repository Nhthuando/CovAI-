import { join } from 'node:path';
import PDFDocument from 'pdfkit';

export function textPdf(pages) {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({ autoFirstPage: false });
    const chunks = [];
    document.on('data', chunk => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.on('error', reject);
    for (const line of pages) {
      document.addPage();
      if (line) document.font(join(process.env.WINDIR || 'C:/Windows', 'Fonts', 'arial.ttf')).text(line);
    }
    document.end();
  });
}
