import { useState } from "react";

type Props = {
  pubkey: string;
  isFollowing: boolean;
  onToggleFollow: (pubkey: string) => Promise<void> | void;
  onError?: (message: string) => void;
};

export function FollowButton({ pubkey, isFollowing, onToggleFollow, onError }: Props) {
  const [busy, setBusy] = useState(false);

  async function handleClick() {
    if (busy) return;
    setBusy(true);
    onError?.("");
    try {
      await onToggleFollow(pubkey);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Could not update follow");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className={`follow-button${isFollowing ? " following" : ""}`}
      aria-label={isFollowing ? "Unfollow" : "Follow"}
      aria-pressed={isFollowing}
      disabled={busy}
      onClick={handleClick}
    >
      {isFollowing ? "Following" : "Follow"}
    </button>
  );
}
