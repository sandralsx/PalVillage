import qrcode from './vendor/qrcode.js';
import { characterOf } from './characters.js';

const cacheKey = 'palvillage.pendingInviteCode.v1';
const lifetime = 7 * 86400000;
const validCode = code => typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code);

// Only pass a new code after this installation has validated it.
export function retainedInvite(storage, validatedCode = '', timestamp = Date.now()) {
  try {
    const value = JSON.parse(storage.getItem(cacheKey) || 'null');
    if (value?.version === 2 && validCode(value.code) && Number.isFinite(value.receivedAt) && timestamp >= value.receivedAt && timestamp - value.receivedAt < lifetime) return value.code;
    storage.removeItem(cacheKey);
    if (validCode(validatedCode)) {
      storage.setItem(cacheKey, JSON.stringify({version:2,code:validatedCode,receivedAt:timestamp}));
      return validatedCode;
    }
  } catch { return validCode(validatedCode) ? validatedCode : ''; }
  return '';
}
export function forgetInvite(storage) { try { storage.removeItem(cacheKey); } catch {} }
let previousQR;
export function invitationQR(url) {
  if (previousQR?.url === url) return previousQR;
  const qr = qrcode(0, 'M');
  qr.addData(url, 'Byte');
  qr.make();
  previousQR = {url, qr, image:qr.createDataURL(4,16)};
  return previousQR;
}
const loadImage = src => new Promise((resolve,reject)=>{
  const image = new Image(); image.onload = ()=>resolve(image); image.onerror = ()=>reject(new Error('The poster image could not be loaded. Please try again.')); image.src = src;
});
function fittedText(context, text, x, y, width) {
  let value = String(text);
  while (value && context.measureText(value).width > width) value = value.slice(0,-1);
  context.fillText(value === text ? value : value + '…', x, y);
}
export async function downloadInvitation({url,code,character}) {
  const [background, agentAvatar] = await Promise.all([loadImage('assets/referral-background.png'),loadImage(`assets/${characterOf(character).file}`),document.fonts.ready]);
  const poster=document.querySelector('.invite-poster');
  if (!poster) throw new Error('Open your invitation poster and try again.');
  const bounds=poster.getBoundingClientRect(), width=bounds.width, height=bounds.height;
  const canvas=document.createElement('canvas');canvas.width=1098;canvas.height=1433;
  const context=canvas.getContext('2d');context.scale(1098/width,1433/height);
  context.beginPath();context.roundRect(0,0,width,height,24);context.clip();
  context.drawImage(background,0,0,1098,1433);
  const shade=context.createLinearGradient(0,0,0,height);shade.addColorStop(0,'#102b5000');shade.addColorStop(.65,'#102b5000');shade.addColorStop(.82,'#102b504d');shade.addColorStop(1,'#102b50bf');context.fillStyle=shade;context.fillRect(0,0,width,height);
  const box=element=>{const r=element.getBoundingClientRect();return {x:r.x-bounds.x,y:r.y-bounds.y,width:r.width,height:r.height};};
  for (const selector of ['h3','.invite-code-label','.invite-code','.invite-by small','.invite-by strong']) {
    const element=poster.querySelector(selector), r=box(element), style=getComputedStyle(element);
    context.fillStyle=style.color;context.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily;
    context.letterSpacing=style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;context.textBaseline='top';
    fittedText(context,element.textContent,r.x,r.y+(parseFloat(style.lineHeight)-parseFloat(style.fontSize))/2,r.width);
  }
  context.letterSpacing='0px';
  for (const element of poster.querySelectorAll('.invite-by .avatar')) {
    const r=box(element), style=getComputedStyle(element);
    context.save();context.beginPath();context.arc(r.x+r.width/2,r.y+r.height/2,r.width/2,0,Math.PI*2);context.clip();
    context.fillStyle=style.backgroundColor;context.fillRect(r.x,r.y,r.width,r.height);
    if (element.querySelector('img')) context.drawImage(agentAvatar,r.x,r.y,r.width,r.height);
    else {context.fillStyle=style.color;context.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily;context.textAlign='center';context.textBaseline='middle';context.fillText(element.textContent,r.x+r.width/2,r.y+r.height/2);}
    context.restore();context.beginPath();context.arc(r.x+r.width/2,r.y+r.height/2,r.width/2-1,0,Math.PI*2);context.strokeStyle='white';context.lineWidth=2;context.stroke();
  }
  const qrBox=box(poster.querySelector('.invite-qr')), qrImage=box(poster.querySelector('.invite-qr img'));
  context.fillStyle='white';context.beginPath();context.roundRect(qrBox.x,qrBox.y,qrBox.width,qrBox.height,10);context.fill();
  const {qr}=invitationQR(url), count=qr.getModuleCount(), scale=qrImage.width/(count+8);
  context.fillStyle='#202020';
  for(let y=0;y<count;y++)for(let x=0;x<count;x++)if(qr.isDark(y,x))context.fillRect(qrImage.x+(x+4)*scale,qrImage.y+(y+4)*scale,scale+.08,scale+.08);
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  if (!blob) throw new Error('Your poster could not be saved. Please try again.');
  const link=document.createElement('a');const objectURL=URL.createObjectURL(blob);link.href=objectURL;link.download=`palvillage-invite-${code}.png`;link.click();setTimeout(()=>URL.revokeObjectURL(objectURL),10000);
}
