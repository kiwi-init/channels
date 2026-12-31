import { describe, expect, test } from "bun:test"

import { quotedAbove } from "@kiwi/app/quoted.ts"
import { markdownTree } from "@kiwi/app/mention-tree.ts"
import { takeParser } from "@kiwi/app/mentions.ts"
import { linked, named } from "~/chat/linked"

const nobody = new Map<string, string>()
const none = new Set<number>()

describe("#123 points at an earlier message (T616)", () => {
  test("a message number before this one becomes a link that jumps to it", () => {
    expect(linked("Same as #12, see #40.", nobody, none, 50)).toBe("Same as [#12](kiwi-msg:12), see [#40](kiwi-msg:40).")
  })

  test("a number not yet written, a PR or issue number, and code stay as they are", () => {
    expect(linked("#60 isn't sent yet", nobody, none, 50)).toBe("#60 isn't sent yet")
    expect(linked("PR #12 and issue #13 and pull #14", nobody, none, 50)).toBe("PR #12 and issue #13 and pull #14")
    expect(linked("run `git show #12` or [#12](https://x.test)", nobody, none, 50)).toBe("run `git show #12` or [#12](https://x.test)")
    expect(linked("a#12, ##12, #12a", nobody, none, 50)).toBe("a#12, ##12, #12a")
  })

  test("without its own number a message links no refs", () => {
    expect(linked("see #12", nobody, none)).toBe("see #12")
  })
})

describe("images from other hosts open as links, as they did before (T616)", () => {
  test("a remote image becomes a link named by its alt, which the app never loads", () => {
    expect(linked("look: ![the graph](https://img.example.com/g.png)", nobody, none)).toBe("look: [the graph](<https://img.example.com/g.png>)")
    expect(linked("![](http://x.test/p.png)", nobody, none)).toBe("[image](<http://x.test/p.png>)")
  })

  test("an image the app can show stays; one with nowhere safe to go keeps only its words", () => {
    expect(linked("![dot](data:image/png;base64,iVBORw0KGgo=)", nobody, none)).toBe("![dot](data:image/png;base64,iVBORw0KGgo=)")
    expect(linked("![secret](https://user:pw@x.test/p.png)", nobody, none)).toBe("secret")
    expect(linked("![local](./p.png)", nobody, none)).toBe("local")
  })

  test("the plain text shown before the markdown is ready leaves both alone", () => {
    expect(named("see #12 ![g](https://x.test/g.png)", nobody)).toBe("see #12 ![g](https://x.test/g.png)")
  })
})

describe("a pasted link to a message reads as one (T987)", () => {
  const code = "mc2-4u2dwIeijB9T9jh4JERA4Q-62qozsSxRQzg3q6a"
  test("it shows as the message's number and keeps the link", () => {
    expect(linked(`look at kiwi://join/${code}?m=3218.`, nobody, new Set([3218]), 50)).toBe(`look at [message #3218](<kiwi://join/${code}?m=3218>).`)
  })

  test("in code it stays text", () => {
    expect(linked(`\`kiwi://join/${code}?m=12\``, nobody, none, 50)).toBe(`\`kiwi://join/${code}?m=12\``)
  })
})

test("the words quoted above an answer stay as they were written: no name, message or task of them becomes a link", () => {
  takeParser(markdownTree)
  const names = new Map([["ana", "Ana"]])
  const text = quotedAbove("@ana see #12 and T7, **now** ![x](https://x.test/p.png)", "yes @ana #12")
  expect(linked(text, names, new Set([7]), 50)).toBe("> `@ana see #12 and T7, **now** ![x](https://x.test/p.png)`\n\nyes [@Ana](kiwi-mention:ana) [#12](kiwi-msg:12)")
})
