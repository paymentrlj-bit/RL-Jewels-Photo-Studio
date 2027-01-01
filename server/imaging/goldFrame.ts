import sharp from 'sharp';

// The studio matte is white. A continuous gold-coloured run at its edge
// indicates a cut strand even when the pendant and clasp fit inside.
export async function goldTouchesFrame(image: Buffer): Promise<boolean> {
  const {data,info} = await sharp(image).flatten({background:'white'}).toColourspace('srgb').removeAlpha().resize({width:512,height:512,fit:'inside',withoutEnlargement:true}).raw().toBuffer({resolveWithObject:true});
  function checkLine(start:number, step:number, length:number) {
    let run = 0;
    for (let n=0;n<length;n++) {
      const i = (start+n*step)*3;
      run = data[i]-data[i+2]>35 && data[i+1]-data[i+2]>12 ? run+1 : 0;
      if (run>=3) return true;
    }
    return false;
  }
  const {width:w,height:h}=info;
  return checkLine(0,1,w) || checkLine((h-1)*w,1,w) || checkLine(0,w,h) || checkLine(w-1,w,h);
}
