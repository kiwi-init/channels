const pending = new Map<string, number>()

export const uploading = (block: string): boolean => (pending.get(block) ?? 0) > 0

export function startUpload(block: string): () => void {
  pending.set(block, (pending.get(block) ?? 0) + 1)
  let done = false
  return () => {
    if (done) return
    done = true
    const left = (pending.get(block) ?? 1) - 1
    if (left > 0) return void pending.set(block, left)
    pending.delete(block)
  }
}
