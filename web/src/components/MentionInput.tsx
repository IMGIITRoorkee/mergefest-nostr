import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { nip19, type Relay } from "nostr-tools";
import type { Handles } from "../lib/handles";
import { mentionQuery } from "../lib/mentions";
import { parseProfile, type Profile } from "../lib/posts";

type Props = Omit<ComponentProps<"textarea">, "value" | "onChange"> & {
  value: string;
  onChange: (text: string) => void;
  handles?: Handles;
  relay: Relay;
};

export function MentionInput({ value, onChange, handles, relay, onKeyDown, ...props }: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const composing = useRef(false);
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.focus();
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [value]);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});

  useEffect(() => {
    if (!handles?.size) return;
    const sub = relay.subscribe([{ kinds: [0], authors: [...handles.keys()] }], {
      onevent(event) {
        const profile = parseProfile(event);
        if (!profile) return;
        setProfiles((current) =>
          (current[event.pubkey]?.createdAt ?? -1) >= profile.createdAt
            ? current
            : { ...current, [event.pubkey]: profile },
        );
      },
    });
    return () => sub.close();
  }, [relay, handles]);

  const query = mentionQuery(value, caret);
  const suggestions =
    !dismissed && query
      ? [...(handles ?? [])]
          .filter(([key, handle]) =>
            [handle, profiles[key]?.name ?? ""].some((name) =>
              name.normalize("NFC").toLowerCase().includes(query.query),
            ),
          )
          .slice(0, 8)
      : [];
  const selected = Math.min(active, Math.max(0, suggestions.length - 1));

  function choose(key: string) {
    if (!query || composing.current || props.readOnly) return;
    const code = `nostr:${nip19.nprofileEncode({ pubkey: key })} `;
    const nextCaret = query.start + code.length;
    pendingCaret.current = nextCaret;
    onChange(value.slice(0, query.start) + code + value.slice(query.end));
    setDismissed(true);
    setCaret(nextCaret);
  }

  return (
    <div className="mention-input">
      <textarea
        {...props}
        ref={input}
        value={value}
        aria-autocomplete="list"
        aria-controls={suggestions.length ? id : undefined}
        aria-expanded={suggestions.length > 0}
        aria-activedescendant={suggestions.length ? `${id}-${selected}` : undefined}
        onChange={(event) => {
          onChange(event.target.value);
          setCaret(event.target.selectionStart);
          setActive(0);
          setDismissed(false);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onBlur={() => setDismissed(true)}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          setCaret(event.currentTarget.selectionStart);
          setDismissed(false);
        }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (suggestions.length) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActive(
                (selected + (event.key === "ArrowDown" ? 1 : -1) + suggestions.length) %
                  suggestions.length,
              );
              return;
            }
            if (
              (event.key === "Enter" || event.key === "Tab") &&
              !event.ctrlKey &&
              !event.metaKey
            ) {
              event.preventDefault();
              choose(suggestions[selected][0]);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setDismissed(true);
              return;
            }
          }
          onKeyDown?.(event);
        }}
      />
      {suggestions.length > 0 && (
        <div id={id} role="listbox" aria-label="Mention a member" className="mention-options">
          {suggestions.map(([key, handle], index) => (
            <button
              id={`${id}-${index}`}
              key={key}
              type="button"
              role="option"
              aria-selected={index === selected}
              aria-label={`@${handle}${profiles[key]?.name ? ` ${profiles[key].name}` : ""}`}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => choose(key)}
            >
              <strong>@{handle}</strong>
              {profiles[key]?.name && <span>{profiles[key].name}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
