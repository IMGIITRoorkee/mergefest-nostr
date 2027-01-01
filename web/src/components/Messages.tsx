import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import { nowSeconds } from "../lib/clock";
import {
  dmReconnectSince,
  flushPendingWraps,
  GIFT_WRAP_KIND,
  groupConversations,
  loadAcceptedPeers,
  loadReadAt,
  resolveRecipient,
  saveAcceptedPeers,
  saveReadAt,
  sendDirectMessage,
  unwrapDirectMessage,
  type Conversation,
  type DirectMessage,
} from "../lib/dm";
import type { Handles } from "../lib/handles";
import { shortKey } from "../lib/keys";
import { RelativeTime } from "./RelativeTime";

type Props = {
  relay: Relay;
  secretKey: Uint8Array;
  pubkey: string;
  connected: boolean;
  handles: Handles;
  follows: readonly string[];
};

export function Messages({ relay, secretKey, pubkey, connected, handles, follows }: Props) {
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  const [selectedPeer, setSelectedPeer] = useState<string | null>(null);
  const [recipientInput, setRecipientInput] = useState("");
  const [recipientError, setRecipientError] = useState("");
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  const [sending, setSending] = useState(false);
  const [showRequests, setShowRequests] = useState(false);
  const [readAt, setReadAt] = useState(() => loadReadAt(pubkey));
  const [acceptedPeers, setAcceptedPeers] = useState<Set<string>>(() => loadAcceptedPeers(pubkey));

  const seenWrapIdsRef = useRef<Set<string>>(new Set());
  const lastConnectedAtRef = useRef<number | null>(null);

  // Subscribe to kind 1059 gift wraps addressed to this user; on reconnect look back 49 hours.
  useEffect(() => {
    if (!connected) return;
    const filter: Filter = { kinds: [GIFT_WRAP_KIND], "#p": [pubkey] };
    if (lastConnectedAtRef.current !== null) {
      filter.since = dmReconnectSince(lastConnectedAtRef.current);
    }

    const sub = relay.subscribe([filter], {
      onevent(event: Event) {
        if (seenWrapIdsRef.current.has(event.id)) return;
        seenWrapIdsRef.current.add(event.id);
        const dm = unwrapDirectMessage(event, secretKey, pubkey);
        if (!dm) return;
        setMessages((prev) => (prev.some((m) => m.id === dm.id) ? prev : [...prev, dm]));
      },
    });

    void flushPendingWraps(relay, pubkey);

    return () => {
      lastConnectedAtRef.current = nowSeconds();
      sub.close();
    };
  }, [relay, secretKey, pubkey, connected]);

  const { inbox, requests } = useMemo(
    () => groupConversations(messages, pubkey, handles, follows, readAt, acceptedPeers),
    [messages, pubkey, handles, follows, readAt, acceptedPeers],
  );

  const activeConversation: Conversation | null = useMemo(() => {
    if (!selectedPeer) return null;
    return (
      inbox.find((c) => c.peer === selectedPeer) ??
      requests.find((c) => c.peer === selectedPeer) ?? {
        peer: selectedPeer,
        messages: [],
        lastMessage: {
          id: "",
          wrapId: "",
          sender: pubkey,
          recipient: selectedPeer,
          peer: selectedPeer,
          content: "",
          createdAt: 0,
        },
        isRequest: false,
        isVerifiedMember: handles.has(selectedPeer),
        unreadCount: 0,
      }
    );
  }, [selectedPeer, inbox, requests, pubkey, handles]);

  function markPeerRead(peer: string, timestamp: number) {
    if (timestamp <= (readAt.get(peer) ?? 0)) return;
    const next = new Map(readAt);
    next.set(peer, timestamp);
    setReadAt(next);
    saveReadAt(pubkey, next);
  }

  function openConversation(peer: string, lastTimestamp?: number) {
    setSelectedPeer(peer);
    setSendError("");
    if (lastTimestamp) markPeerRead(peer, lastTimestamp);
  }

  function acceptRequest(peer: string) {
    const next = new Set(acceptedPeers);
    next.add(peer);
    setAcceptedPeers(next);
    saveAcceptedPeers(pubkey, next);
  }

  function handleStartConversation(event: FormEvent) {
    event.preventDefault();
    setRecipientError("");
    try {
      const peer = resolveRecipient(recipientInput, handles, pubkey);
      setRecipientInput("");
      openConversation(peer);
    } catch (err) {
      setRecipientError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSend(event: FormEvent) {
    event.preventDefault();
    if (!selectedPeer || !connected || sending) return;
    const text = draft.trim();
    if (!text) return;

    setSending(true);
    setSendError("");
    try {
      const sent = await sendDirectMessage(relay, secretKey, pubkey, selectedPeer, text);
      setMessages((prev) => (prev.some((m) => m.id === sent.id) ? prev : [...prev, sent]));
      setDraft("");
      markPeerRead(selectedPeer, sent.createdAt);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not send message.");
    } finally {
      setSending(false);
    }
  }

  function labelFor(peer: string): string {
    const handle = handles.get(peer);
    return handle ? `@${handle}` : shortKey(peer);
  }

  return (
    <section className="messages-view" aria-label="Private messages">
      <div className="messages-sidebar">
        <form className="messages-new-form" onSubmit={handleStartConversation}>
          <input
            value={recipientInput}
            onChange={(e) => setRecipientInput(e.target.value)}
            placeholder="Message @handle or npub"
            aria-label="Start conversation with"
          />
          <button type="submit">Start</button>
        </form>
        {recipientError && <p className="error">{recipientError}</p>}

        <h3 className="messages-heading">Conversations</h3>
        {inbox.length === 0 ? (
          <p className="muted">No conversations yet.</p>
        ) : (
          <ul className="messages-list">
            {inbox.map((convo) => (
              <li key={convo.peer}>
                <button
                  type="button"
                  className={selectedPeer === convo.peer ? "messages-item active" : "messages-item"}
                  onClick={() => openConversation(convo.peer, convo.lastMessage.createdAt)}
                >
                  <span className="messages-item-top">
                    <strong>{labelFor(convo.peer)}</strong>
                    {convo.unreadCount > 0 && (
                      <span className="messages-unread" aria-label={`${convo.unreadCount} unread`}>
                        {convo.unreadCount}
                      </span>
                    )}
                  </span>
                  <span className="messages-preview">{convo.lastMessage.content}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {requests.length > 0 && (
          <div className="messages-requests">
            <button
              type="button"
              className="link"
              aria-expanded={showRequests}
              onClick={() => setShowRequests((open) => !open)}
            >
              Message requests ({requests.length})
            </button>
            {showRequests && (
              <ul className="messages-list">
                {requests.map((convo) => (
                  <li key={convo.peer}>
                    <button
                      type="button"
                      className={
                        selectedPeer === convo.peer ? "messages-item active" : "messages-item"
                      }
                      onClick={() => openConversation(convo.peer, convo.lastMessage.createdAt)}
                    >
                      <span className="messages-item-top">
                        <strong>{labelFor(convo.peer)}</strong>
                        {!convo.isVerifiedMember && (
                          <span className="messages-unverified">Not a verified member</span>
                        )}
                      </span>
                      <span className="messages-preview">{convo.lastMessage.content}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="messages-thread">
        {!activeConversation ? (
          <p className="muted">Select a conversation or start a new private message.</p>
        ) : (
          <>
            <header className="messages-thread-header">
              <div>
                <strong>{labelFor(activeConversation.peer)}</strong>
                {!activeConversation.isVerifiedMember && (
                  <span className="messages-unverified">Not a verified member</span>
                )}
              </div>
              {activeConversation.isRequest && (
                <button
                  type="button"
                  className="link"
                  onClick={() => acceptRequest(activeConversation.peer)}
                >
                  Accept request
                </button>
              )}
            </header>

            <div className="messages-history" role="log" aria-label="Message history">
              {activeConversation.messages.length === 0 ? (
                <p className="muted">No messages yet. Say hello!</p>
              ) : (
                activeConversation.messages.map((msg) => {
                  const mine = msg.sender === pubkey;
                  return (
                    <div
                      key={msg.id}
                      className={mine ? "dm-bubble dm-mine" : "dm-bubble dm-theirs"}
                    >
                      <p className="dm-text">{msg.content}</p>
                      <span className="dm-meta">
                        <RelativeTime createdAt={msg.createdAt} />
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            {sendError && <p className="error">{sendError}</p>}
            <form className="messages-compose" onSubmit={handleSend}>
              <textarea
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={
                  connected ? "Write a private message..." : "Waiting for relay connection..."
                }
                aria-label="Private message"
                disabled={!connected || sending}
              />
              <button type="submit" disabled={!connected || sending || !draft.trim()}>
                {sending ? "Sending..." : "Send"}
              </button>
            </form>
          </>
        )}
      </div>
    </section>
  );
}
