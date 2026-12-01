// 調べもの用: 領域分けの工程ごとのラベル（色分け）と仕上がりを、指定した範囲で横に並べる。
//   npx vite-node tools/linecheck/labels.ts -- <お手本の id か画像ファイル> <age3|age5|age8|max> <x0,y0,x1,y1（元画像の座標）> <出力.png>
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import * as L from '../../src/lineart';
import { SCENES, sceneSvg } from './scenes';
const [file, preset, box, out] = process.argv.slice(2).filter(a=>a!=='--');
const sc = SCENES.find(s=>s.id===file); const img = sc ? await sharp(Buffer.from(sceneSvg(sc))).png().toBuffer() : readFileSync(file);
const meta = await sharp(img).metadata();
const scale = Math.min(1600 / Math.max(meta.width!, meta.height!), 4);
const w = Math.round(meta.width! * scale), h = Math.round(meta.height! * scale);
const { data } = await sharp(img).flatten({ background: '#fff' }).resize(w, h, { fit: 'fill', kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
const params = preset === 'max' ? { thickness: 6, detail: 10 } : (L.PRESETS as any)[preset];
const maps = L.computeEdgeMaps(rgba, w, h, scale);
const st: [string, Int32Array][] = [];
L.debugStages.labels = (k, l) => st.push([k, l]);
const fin = L.renderLineArt(maps, { ...params, centerLine: true });
const [x0,y0,x1,y1] = box.split(',').map(v=>Math.round(Number(v)*scale));
const cw=x1-x0, ch=y1-y0;
const panels: Buffer[] = [];
const hash=(l:number)=>[(l*97)%200+40,(l*57)%200+40,(l*31)%200+40];
const orig=Buffer.alloc(cw*ch*3);
for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){const i=((y+y0)*w+x+x0)*4;orig.set([rgba[i],rgba[i+1],rgba[i+2]],(y*cw+x)*3);}
panels.push(orig);
for (const [k,l] of st){const b=Buffer.alloc(cw*ch*3);for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){const v=l[(y+y0)*w+x+x0];b.set(v<0?[0,0,0]:hash(v),(y*cw+x)*3);}panels.push(b);}
const f=Buffer.alloc(cw*ch*3);for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){const i=((y+y0)*w+x+x0)*4;f.fill(fin[i],(y*cw+x)*3,(y*cw+x)*3+3);}panels.push(f);
const comp=panels.map((p,i)=>({input:p,raw:{width:cw,height:ch,channels:3 as const},left:i*(cw+6),top:0}));
await sharp({create:{width:panels.length*(cw+6),height:ch,channels:3,background:'#fff'}}).composite(comp).png().toFile(out);
console.log(st.map(s=>s[0]).join(' '));
