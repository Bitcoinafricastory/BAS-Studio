/**
 * True on an online copy of Studio, where anyone on the internet can reach the sign-in page and
 * there is no Whisper: our own server (STUDIO_HOSTED=1, set by the website repo's droplet/setup.sh)
 * or Vercel. False on your own computer.
 */
export function isHosted(): boolean {
  return Boolean(process.env.STUDIO_HOSTED || process.env.VERCEL);
}
