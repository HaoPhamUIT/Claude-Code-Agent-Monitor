/**
 * @file RunRating.tsx
 * @description The rating strip under a finished run's conversation in the
 * command centre. The person gives 1–5 stars and an optional note; once rated
 * it shows the task score and how it was reached (the star base, how the run
 * went and its token use), with a way to change the rating. Before rating it
 * shows what the run did, without a score.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Star } from "lucide-react";
import type { RunOutcome, RunRating as Rating, RunTaskScore } from "../../lib/api";
import { fmt } from "../../lib/format";

const STARS = [1, 2, 3, 4, 5];

export interface RunRatingProps {
  outcome: RunOutcome | null;
  rating: Rating | null;
  score: RunTaskScore | null;
  saving: boolean;
  onRate: (stars: number, note: string) => void;
}

function tokensText(t: TFunction<"command">, outcome: RunOutcome | null): string {
  if (!outcome || outcome.tokens === null) return t("rating.tokensUnknown");
  return t("rating.tokens", { tokens: `${outcome.tokensApprox ? "~" : ""}${fmt(outcome.tokens)}` });
}

function evidence(t: TFunction<"command">, outcome: RunOutcome | null): string[] {
  if (!outcome) return [];
  return [
    t("rating.turns", { n: outcome.turns }),
    tokensText(t, outcome),
    t(`rating.run.${outcome.health}`),
  ];
}

function withPenalty(label: string, penalty: number): string {
  return penalty > 0 ? `${label} −${penalty}%` : label;
}

export function RunRating({ outcome, rating, score, saving, onRate }: RunRatingProps) {
  const { t } = useTranslation("command");
  const [editing, setEditing] = useState(rating === null);
  const [stars, setStars] = useState(rating?.stars ?? 0);
  const [hover, setHover] = useState(0);
  const [note, setNote] = useState(rating?.note ?? "");

  if (!editing && rating && score) {
    const parts = [
      t("rating.base", { stars: rating.stars, base: score.base }),
      withPenalty(t(`rating.run.${score.run}`), score.runPenalty),
      withPenalty(tokensText(t, outcome), score.tokenPenalty),
    ];
    return (
      <div className="flex flex-col gap-1.5 border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex" role="img" aria-label={t("rating.starLabel", { n: rating.stars })}>
            {STARS.map((n) => (
              <Star
                key={n}
                className={`w-4 h-4 ${
                  n <= rating.stars ? "fill-amber-400 text-amber-400" : "text-gray-600"
                }`}
                aria-hidden
              />
            ))}
          </span>
          <span className="rounded-md bg-accent/10 px-2 py-0.5 text-xs font-bold text-accent">
            {t("rating.score", { value: score.value })}
          </span>
          <span className="min-w-0 flex-1 text-xs text-gray-400">{parts.join(" · ")}</span>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="min-h-[32px] rounded-lg px-2 text-xs font-semibold text-accent hover:bg-surface-4"
          >
            {t("rating.change")}
          </button>
        </div>
        {rating.note && (
          <p className="whitespace-pre-wrap text-[13px] text-gray-300">{rating.note}</p>
        )}
        <p className="text-[11px] text-gray-500">{t("rating.formula")}</p>
      </div>
    );
  }

  const shown = hover || stars;
  const facts = evidence(t, outcome);
  return (
    <form
      className="flex flex-col gap-2 border-t border-border px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (stars > 0 && !saving) onRate(stars, note.trim());
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-[13px] font-bold text-gray-100">{t("rating.title")}</span>
        <span className="flex" onMouseLeave={() => setHover(0)}>
          {STARS.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={stars === n}
              aria-label={t("rating.starLabel", { n })}
              onMouseEnter={() => setHover(n)}
              onFocus={() => setHover(n)}
              onBlur={() => setHover(0)}
              onClick={() => setStars(n)}
              className="rounded p-1 hover:bg-surface-4"
            >
              <Star
                className={`w-5 h-5 ${
                  n <= shown ? "fill-amber-400 text-amber-400" : "text-gray-500"
                }`}
                aria-hidden
              />
            </button>
          ))}
        </span>
        {facts.length > 0 && <span className="text-xs text-gray-500">{facts.join(" · ")}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={note}
          maxLength={2000}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t("rating.notePlaceholder")}
          aria-label={t("rating.noteLabel")}
          className="min-w-[12rem] flex-1 rounded-lg border border-border-light bg-surface-1 px-3 py-2 text-sm text-gray-100 placeholder:text-gray-500 focus:border-accent focus:outline-none"
        />
        {rating && (
          <button
            type="button"
            onClick={() => {
              setEditing(false);
              setStars(rating.stars);
              setNote(rating.note ?? "");
            }}
            className="inline-flex h-9 items-center rounded-lg px-3 text-[13px] font-medium text-gray-400 hover:bg-surface-4 hover:text-gray-200"
          >
            {t("rating.cancel")}
          </button>
        )}
        <button
          type="submit"
          disabled={stars === 0 || saving}
          className="inline-flex h-9 items-center rounded-lg bg-accent px-3.5 text-[13px] font-semibold text-white hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-surface-5 disabled:text-gray-500"
        >
          {saving ? t("rating.saving") : t("rating.save")}
        </button>
      </div>
    </form>
  );
}
