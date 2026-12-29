export function hostOf(url: string): string {
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).host || url
  } catch {
    // Not a URL yet: the relay refuses it with its own words after the confirm.
    return url
  }
}
