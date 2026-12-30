export const BASE_TITLE = "Channels"

let unread = 0
let name = BASE_TITLE

const show = (): void => void (document.title = unread > 0 ? `(${unread}) ${name}` : name)

export function titleCount(count: number): void {
  unread = count
  show()
}

export function titleName(next: string): void {
  name = next
  show()
}
