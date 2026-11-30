import { useLingui } from "@lingui/react/macro";
import { COMPOSER_PHRASE_MAX_LENGTH } from "@rakazo/core";
import { Button, Input } from "@rakazo/ui-web";
import { X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

export function ComposerPhraseManager({
  phrases,
  onChange,
  onClose,
}: {
  phrases: readonly string[];
  onChange: (phrase: string, remove: boolean) => boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [failed, setFailed] = useState(false);
  const phrase = value.trim();
  const exists = phrases.includes(phrase);
  useLayoutEffect(() => input.current?.focus(), []);

  function change(remove: boolean) {
    if (!onChange(phrase, remove)) {
      setFailed(true);
      return;
    }
    setValue("");
    setFailed(false);
    input.current?.focus();
  }

  return (
    <section
      aria-label={t`Saved phrases`}
      className="mb-2 rounded-[14px] border border-border bg-muted px-4 py-2"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="mb-1 flex items-center justify-between">
        <span className="text-body font-medium">{t`Saved phrases`}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t`Close saved phrases`}
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (phrase && !exists) change(false);
        }}
      >
        <Input
          ref={input}
          aria-label={t`Phrase`}
          placeholder={t`Phrase`}
          maxLength={COMPOSER_PHRASE_MAX_LENGTH}
          value={value}
          dir="auto"
          className="min-w-0"
          onChange={(event) => {
            setFailed(false);
            setValue(event.target.value);
          }}
        />
        {exists ? (
          <Button type="button" variant="outline" className="min-w-20" onClick={() => change(true)}>
            {t`Remove`}
          </Button>
        ) : (
          <Button type="submit" variant="outline" className="min-w-20" disabled={!phrase}>
            {t`Save`}
          </Button>
        )}
      </form>
      {failed ? (
        <div
          role="alert"
          className="mt-2 text-body-sm text-destructive"
        >{t`Could not update saved phrases.`}</div>
      ) : null}
      {phrases.length ? (
        <ul className="rk-scroll mt-2 max-h-40 overflow-y-auto">
          {phrases.map((saved) => (
            <li key={saved}>
              <Button
                type="button"
                variant="ghost"
                aria-pressed={saved === phrase}
                onClick={() => {
                  setValue(saved);
                  setFailed(false);
                }}
                className="w-full justify-start px-2 aria-pressed:bg-accent"
              >
                <span dir="auto" className="truncate">
                  {saved}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
