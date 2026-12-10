import "~/i18n/en/specs"
import "~/styles/specs.css"

import { useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { later } from "~/kit/later"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import type { Channel, Spec } from "~/model"
import { useGo } from "~/nav"
import { SpecMark } from "~/specs/card"
import { stageLine } from "~/specs/read"
import { specGroupsOf } from "~/v2/parts"

const NewSpec = later(() => import("~/specs/new").then((m) => m.NewSpec))

function SpecLine({ channel, spec, needs }: { channel: Channel; spec: Spec; needs?: boolean }) {
  const go = useGo()
  const line = stageLine(channel, spec)
  return (
    <li>
      <button type="button" className="v2-spec-line" onClick={() => go({ to: "spec", ask: spec.ask })}>
        <SpecMark spec={spec} channel={channel} />
        <span className="v2-spec-line-text">
          <span className="v2-spec-line-title">
            <Title value={spec.title} bare />
          </span>
          <span className={cx("v2-spec-line-meta", needs && "is-needs")}>
            <span className="v2-spec-line-word">{line.word}</span>
            {[line.line, ago(spec.result?.at ?? spec.at)].filter(Boolean).map((part) => ` · ${part}`)}
          </span>
        </span>
      </button>
    </li>
  )
}

function Group({ channel, title, specs, needs }: { channel: Channel; title: string; specs: Spec[]; needs?: boolean }) {
  if (!specs.length) return null
  return (
    <section className="v2-specs-group">
      <h2 className={cx(needs && "is-needs")}>
        {title}
        <span className="num">{specs.length}</span>
      </h2>
      <ul className="v2-spec-lines">
        {specs.map((s) => (
          <SpecLine key={s.ask} channel={channel} spec={s} needs={needs} />
        ))}
      </ul>
    </section>
  )
}

export function SpecsPage({ channel }: { channel: Channel }) {
  const [making, setMaking] = useState(false)
  const groups = specGroupsOf(channel)
  const any = groups.needs.length + groups.working.length + groups.next.length + groups.resolved.length > 0
  return (
    <div className="v2-specs-page">
      <header className="v2-specs-top">
        <h1>{t("v2.specs")}</h1>
        <button type="button" className="v2-specs-new" onClick={() => setMaking(true)}>
          <Icon name="plus" size={13} />
          {t("specs.view.new")}
        </button>
      </header>
      {any ? (
        <>
          <Group channel={channel} title={t("v2.specs.needs")} specs={groups.needs} needs />
          <Group channel={channel} title={t("v2.specs.working")} specs={groups.working} />
          <Group channel={channel} title={t("v2.specs.next")} specs={groups.next} />
          <Group channel={channel} title={t("v2.specs.done")} specs={groups.resolved} />
        </>
      ) : (
        <p className="v2-specs-none">{t("specs.view.empty")}</p>
      )}
      {making && <NewSpec channel={channel} onClose={() => setMaking(false)} />}
    </div>
  )
}
