import "~/i18n/en/v2"
import { t } from "~/i18n/i18n"

export function DraftMoved({ how, now, onDrop }: { how: "changed" | "gone"; now: string | undefined; onDrop: () => void }) {
  return (
    <div className="v2-moved" role="status">
      <p>{t(how === "gone" ? "v2.kept.gone" : "v2.kept.changed")}</p>
      {how === "changed" && <div className="v2-moved-now">{now}</div>}
      <button type="button" className="v2-rail-act" onClick={onDrop}>
        {t("v2.kept.drop.mine")}
      </button>
    </div>
  )
}
