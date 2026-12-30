import { Component, type RefObject } from "react"

export class KeepPlace extends Component<{ box: RefObject<HTMLElement | null> }> {
  override getSnapshotBeforeUpdate(): number {
    return this.props.box.current?.scrollTop ?? 0
  }

  override componentDidUpdate(_props: unknown, _state: unknown, at: number): void {
    const box = this.props.box.current
    if (box && box.scrollTop < at) box.scrollTop = at
  }

  override render(): null {
    return null
  }
}
