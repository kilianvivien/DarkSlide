// Takes the place of `rawReader.ts` in the desktop build, whose own engine
// reads the files, so that 8 MB of browser reader stay out of the app.
export async function readRawFile(): Promise<never> {
  throw new Error('The desktop engine reads RAW files.');
}
