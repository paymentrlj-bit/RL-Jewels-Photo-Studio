// Encode off the interaction path and preserve the API's JPEG data URL format.
export function canvasJpeg(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Could not save this photo. Try again.'));
    canvas.toBlob(blob => {
      if (!blob) return fail();
      const reader = new FileReader();
      reader.onerror = reader.onabort = fail;
      reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : fail();
      reader.readAsDataURL(blob);
    }, 'image/jpeg', quality);
  });
}
