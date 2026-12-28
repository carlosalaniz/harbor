// A notification's "Install now" (decision 164) lands on Settings → Overview with the update's confirm dialog open.
// Kept out of Settings.tsx, which loads only when opened (#62): the request waits here until Overview is on screen.
let requested = false;
export function requestHarborUpdate(): void {
  requested = true;
  window.dispatchEvent(new Event('harbor:update-now'));
}
export function takeHarborUpdateRequest(): boolean {
  const was = requested;
  requested = false;
  return was;
}
