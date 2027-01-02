import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import type { Event, Filter, Relay } from "nostr-tools";
import { fetchRelayInformation } from "nostr-tools/nip11";
import {
  BOOKMARK_LIST_KIND,
  bookmarkKey,
  bookmarkRefForCalendarEvent,
  bookmarkRefForEvent,
  buildSignedBookmarkList,
  parseBookmarkList,
  resolveBookmarkedItems,
  selectNewestBookmarkList,
  type BookmarkRef,
} from "../lib/bookmarks";
import {
  CALENDAR_KINDS,
  NOTICE_KIND,
  replacementAddress,
  isCalendarKind,
  parseCalendarEvent,
  upsertFeedItem,
  type CalendarEvent,
} from "../lib/events";
import { expiresAt, expiryLabel, hideExpired, isExpired, useExpiryClock } from "../lib/expiry";
import { nowSeconds } from "../lib/clock";
import { DELETION_KIND, removeDeleted } from "../lib/deletions";
import type { Handles } from "../lib/handles";
import { useLikes } from "../lib/likes";
import { hiddenNotices, type HiddenNotice } from "../lib/reports";
import { NOTHING_MUTED, type Mutes } from "../lib/mutes";
import { groupThreads, parseThread } from "../lib/threads";
import { subscribeToPosts } from "../lib/relay";
import { publicKeyOf, shortKey } from "../lib/keys";
import {
  emptyFeed,
  formatFullTime,
  newPostCount,
  newPostsLabel,
  parseProfile,
  receivePost,
  showWaiting,
  type FeedPosts,
  type Profile,
} from "../lib/posts";
import { POLL_KIND, parsePoll } from "../lib/polls";
import { MAX_REACTION_BATCH_IDS } from "../lib/reactions";
import { PollCard } from "./PollCard";
import { Composer, type ReplyDraft } from "./Composer";
import { Delete } from "./Delete";
import { EventCard } from "./EventCard";
import { Report } from "./Report";
import { Post } from "./Post";
import { RelayStatus } from "./RelayStatus";
import { navigate } from "../lib/route";

const PROFILE_KIND = 0;
const POST_KIND = 1;

type FeedTab = "all" | "bookmarks" | "mentions";

type Props = {
  relay: Relay;
  handles: Handles;
  currentPubkey?: string | null;
  canCreateEvents?: boolean;
  onEditEvent?: (event: CalendarEvent) => void;
  secretKey?: Uint8Array | null;
  connected?: boolean;
  reactionsPaused?: boolean;
  /** Sends a post or reply to all your write relays. */
  publishPost?: (event: Event) => Promise<unknown>;
  /** Sends your post again to the relays that didn't take it. */
  onRetry?: (event: Event, urls: string[]) => void;
  followingPubkeys?: readonly string[];
  onToggleFollow?: (pubkey: string) => Promise<void> | void;
  mutes?: Mutes;
  onMute?: (pubkey: string, name: string) => Promise<void>;
  /** Show only this key's posts, for a member's page. */
  author?: string;
};

const PAGE_SIZE = 200;
// After a moderation change, wait this long for another one before loading the older pages again.
const MODERATION_WAIT_MS = 1000;
// While your place loads again, show "Loading posts…" for at most this long, however many more
// changes come in that time.
const PLACE_WAIT_MS = 3000;
const FEED_KINDS = [1, POLL_KIND, ...CALENDAR_KINDS, NOTICE_KIND];

// Ask again for this much of what we already have. It covers posts made in the same second as
// the last one we saw, and phones whose clocks are a little slow. Getting a post twice is
// fine, because upsertFeedItem skips the ones it has.
const OVERLAP_SECONDS = 60;

// How long posts have to stop arriving before screen readers are told how many are new.
const ANNOUNCE_DELAY_MS = 1000;

/** Whether you've scrolled past the top of the feed, so a post added there would push down what you're reading. */
function scrolledDown(list: HTMLElement | null): boolean {
  return list !== null && list.getBoundingClientRect().top < 0;
}

/** Where an element is from the top of the page, not of the screen, so scrolling doesn't change it. */
function pageTop(element: Element): number {
  return element.getBoundingClientRect().top + window.scrollY;
}

/**
 * The posts in the feed, however they're wrapped: replies sit inside their thread's row, so
 * they're not direct children of the list.
 */
function postElements(list: HTMLElement): HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>("[data-id]"));
}

type Anchor = { id: string; top: number };

/** The first post you can see, and where it is, passing over any in `leaving`. */
function firstVisiblePost(list: HTMLElement, leaving?: ReadonlySet<string>): Anchor | null {
  const element = postElements(list).find(
    (post) => !leaving?.has(post.dataset.id!) && post.getBoundingClientRect().bottom > 0,
  );
  return element ? { id: element.dataset.id!, top: pageTop(element) } : null;
}

/**
 * How far back the feed was loaded and what you were reading, for when it has to load again. It
 * has no post content, so nothing in it can show a post that has just been hidden.
 */
type ReadingPlace = {
  /** The time the feed was loaded back to, in seconds, or 0 if that was all of it. */
  oldest: number;
  /** When to stop waiting for the older pages and show what has loaded, in milliseconds. */
  showBy: number;
  height: number;
  /** Where posts were on the screen: the first you could see and those after it, then those above. */
  posts: Anchor[];
  /** Whether you've scrolled since, so you shouldn't be taken back. */
  moved: boolean;
  /** The posts behind the "3 new posts" button, and the time of the newest post you had. */
  waiting: ReadonlySet<string>;
  newest: number;
};

function readingPlace(
  list: HTMLElement | null,
  feed: FeedPosts,
  loaded: { oldest: number; showBy: number },
): ReadingPlace {
  const place = {
    ...loaded,
    height: 0,
    posts: [],
    moved: false,
    waiting: new Set(feed.waiting.map((post) => post.id)),
    newest: Math.max(...[...feed.shown, ...feed.waiting].map((post) => post.created_at)),
  };
  if (!list || !scrolledDown(list)) return place;
  const elements = postElements(list);
  const first = elements.findIndex((post) => post.getBoundingClientRect().bottom > 0);
  const nearestFirst =
    first < 0
      ? elements.reverse()
      : [...elements.slice(first), ...elements.slice(0, first).reverse()];
  return {
    ...place,
    height: list.offsetHeight,
    posts: nearestFirst.map((post) => ({
      id: post.dataset.id!,
      top: post.getBoundingClientRect().top,
    })),
  };
}

function addFeedItem(items: Event[], event: Event) {
  if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return items;
  return upsertFeedItem(items, event);
}

function currentTag() {
  return new URLSearchParams(window.location.search).get("tag")?.trim().toLowerCase() ?? "";
}

function ModerationNotices({ secretKey }: { secretKey: Uint8Array }) {
  const [notices, setNotices] = useState<HiddenNotice[]>([]);
  useEffect(() => {
    let active = true;
    hiddenNotices(secretKey)
      .then((items) => {
        if (active) setNotices(items);
      })
      .catch(() => {
        // The public feed still works if this server doesn't support private notices.
      });
    return () => {
      active = false;
    };
  }, [secretKey]);

  if (!notices.length) return null;
  return (
    <section aria-label="Private moderation notices" className="feed">
      {notices.map((notice) => (
        <article className="post" key={notice.id}>
          <div className="post-body">
            <div className="muted">
              Your post from {formatFullTime(notice.created_at)} · Only you
            </div>
            <p className="post-content">
              Hidden by a moderator{notice.reason ? ": " + notice.reason : ""}
            </p>
          </div>
        </article>
      ))}
    </section>
  );
}

export function Feed(props: Props) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const [tag, setTag] = useState(currentTag);
  const [view, setView] = useState<FeedTab>("all");
  const [pageSize, setPageSize] = useState<number | null>(PAGE_SIZE);
  const [trending, setTrending] = useState<{ tag: string; count: number }[]>([]);

  useEffect(() => {
    let active = true;
    fetch("/api/trending")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data || !Array.isArray(data.tags)) return;
        setTrending(data.tags.slice(0, 5));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [revision]);

  useEffect(() => {
    let active = true;
    fetchRelayInformation(props.relay.url)
      .then(({ limitation }) => {
        if (!active) return;
        const limit = limitation?.max_limit;
        setPageSize(
          limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, PAGE_SIZE) : null,
        );
      })
      .catch(() => {
        if (active) setPageSize(null);
      });
    return () => {
      active = false;
    };
  }, [props.relay]);

  useEffect(() => {
    const update = () => setTag(currentTag());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);

  function followHashtag(event: MouseEvent) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    const link = event.target;
    if (!(link instanceof HTMLAnchorElement) || !link.classList.contains("hashtag")) return;
    event.preventDefault();
    navigate(link.href);
  }

  return (
    <div onClick={followHashtag}>
      {!props.author && Boolean(props.secretKey || props.currentPubkey) && (
        <div className="feed-tabs" role="tablist" aria-label="Feed view">
          <button
            type="button"
            role="tab"
            aria-selected={view === "all"}
            className={view === "all" ? "pill active" : "pill"}
            onClick={() => setView("all")}
          >
            All posts
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "bookmarks"}
            className={view === "bookmarks" ? "pill active" : "pill"}
            onClick={() => setView("bookmarks")}
          >
            Bookmarks
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "mentions"}
            className={view === "mentions" ? "pill active" : "pill"}
            onClick={() => setView("mentions")}
          >
            Mentions
          </button>
        </div>
      )}
      {!props.author && view === "all" && !tag && trending.length > 0 && (
        <nav className="trending" aria-label="Trending hashtags">
          <span className="trending-label">Trending:</span>
          {trending.map((item) => (
            <a key={item.tag} className="hashtag" href={"?tag=" + encodeURIComponent(item.tag)}>
              #{item.tag}
            </a>
          ))}
        </nav>
      )}
      {view === "all" && tag && (
        <div className="tag-header">
          <h2>#{tag}</h2>
          <a className="hashtag" href={window.location.pathname}>
            All posts
          </a>
        </div>
      )}
      {!props.author && view === "all" && props.secretKey && !tag && (
        <ModerationNotices
          key={publicKeyOf(props.secretKey) + ":" + revision}
          secretKey={props.secretKey}
        />
      )}
      <FeedSession
        key={JSON.stringify([
          tag,
          view === "mentions",
          props.secretKey ? publicKeyOf(props.secretKey) : props.currentPubkey,
        ])}
        revision={revision}
        {...props}
        tag={view !== "all" ? "" : tag}
        view={view}
        pageSize={pageSize}
        refresh={refresh}
      />
    </div>
  );
}

type ListProps = Props & {
  tag: string;
  view: FeedTab;
  pageSize: number | null;
  refresh: () => void;
};

// The relay invalidates all cached posts on moderation. Keep only the user's unsent text, expiry
// choices and reading place across that remount, never the posts themselves.
function FeedSession({ revision, ...props }: ListProps & { revision: number }) {
  const drafts = useRef(new Map<string, ReplyDraft>());
  const save = useCallback((id: string, draft: ReplyDraft) => {
    drafts.current.set(id, draft);
  }, []);
  const discard = useCallback((id: string) => {
    drafts.current.delete(id);
  }, []);
  const restore = useCallback(() => new Map(drafts.current), []);
  const place = useRef<ReadingPlace | null>(null);
  const savePlace = useCallback((next: ReadingPlace) => {
    place.current = next;
  }, []);
  const restorePlace = useCallback(() => place.current, []);
  return (
    <PostList
      key={revision}
      {...props}
      save={save}
      discard={discard}
      restore={restore}
      savePlace={savePlace}
      restorePlace={restorePlace}
    />
  );
}

/**
 * Matching posts and campus events, newest first. New ones appear as they arrive while you're at
 * the top of the feed. Further down they wait behind a "3 new posts" button, so what you're
 * reading stays put.
 */
function postedByHandleOf(event: Event, handles: Handles): string | undefined {
  const pk = event.tags.find(
    (t) => t[0] === "posted-by" && typeof t[1] === "string" && t[1] && t[1] !== event.pubkey,
  )?.[1];
  return pk ? handles.get(pk) : undefined;
}

function PostList({
  relay,
  handles,
  currentPubkey,
  canCreateEvents,
  onEditEvent,
  secretKey,
  connected,
  reactionsPaused,
  publishPost,
  onRetry,
  followingPubkeys,
  onToggleFollow,
  mutes: latestMutes = NOTHING_MUTED,
  onMute,
  tag,
  view,
  pageSize,
  refresh,
  save,
  discard,
  restore,
  savePlace,
  restorePlace,
  author: onlyAuthor,
}: ListProps & {
  save: (id: string, draft: ReplyDraft) => void;
  discard: (id: string) => void;
  restore: () => Map<string, ReplyDraft>;
  savePlace: (place: ReadingPlace) => void;
  restorePlace: () => ReadingPlace | null;
}) {
  const [bookmarkedExtraItems, setBookmarkedExtraItems] = useState<Event[]>([]);
  const [bookmarkEvents, setBookmarkEvents] = useState<Event[]>([]);
  const [loadedBookmarksSig, setLoadedBookmarksSig] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedPosts>(emptyFeed);
  const [mutes, setMutes] = useState(latestMutes);
  // Muted posts stay in `feed`, so that unmuting brings them back without asking the relay again.
  const items = useMemo(() => feed.shown.filter((p) => !mutes.hides(p)), [feed.shown, mutes]);
  const list = useRef<HTMLElement>(null);
  const bookmarksList = useRef<HTMLElement>(null);
  // Posts you're writing a reply to. They stay on the page if they expire, or the text would go too.
  const [replyingTo, setReplyingTo] = useState<ReadonlySet<string>>(
    () => new Set(restore().keys()),
  );
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [profiles, setProfiles] = useState<Record<string, Profile>>({});
  // The profile events themselves, so a member can report someone's profile.
  const [profileEvents, setProfileEvents] = useState<Record<string, Event>>({});
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  // The last page: its oldest post, how many it had, and how far back it was allowed to go.
  const [cursor, setCursor] = useState<{ oldest: number; count: number; since?: number } | null>(
    null,
  );
  // Without a published limit, only an empty page proves we've reached the end. If the page had a
  // `since`, that's only the end of what we asked for, and older posts carry on from there.
  const until = cursor && cursor.count >= (pageSize ?? 1) ? cursor.oldest : (cursor?.since ?? null);
  const [paging, setPaging] = useState<"idle" | "loading" | "error">("idle");
  const loadButton = useRef<HTMLButtonElement>(null);

  // After a moderation change, load every page you had before, one by one from the relay. Posts
  // hidden since then don't come back, and the ones that were unhidden do.
  const [place] = useState(restorePlace);
  const [gaveUp, setGaveUp] = useState(false);
  const reloading =
    place !== null && !gaveUp && (cursor === null || (until !== null && until > place.oldest));
  // Stop where you had got to, or every change would load a bit more than the last one.
  const stopAt =
    reloading && place.oldest > 0 && Number.isFinite(place.oldest) ? place.oldest : undefined;
  const loadingOlder = paging === "loading" || (reloading && until !== null);
  // A moderator often hides several posts in a row. Each change clears the feed and starts this
  // wait again, so the older pages load once, after the last one.
  const [waited, setWaited] = useState(false);
  const holdOlder = reloading && !waited;
  // If you were scrolled down, show nothing until every page is back, or until that takes too long.
  // An older page can still move a reply down under its post, and that would move what you're reading.
  const [timeUp, setTimeUp] = useState(() => place !== null && Date.now() >= place.showBy);
  const placeLoading = reloading && place.posts.length > 0 && !timeUp;
  const returnTo = useRef(place?.posts ?? null);
  // Where the page is scrolled to if only we have scrolled it. Anywhere else, and you have.
  const scrolledTo = useRef<number | null>(null);
  const moved = useRef(place?.moved ?? false);
  const placeShown = useRef(false);
  // Posts that go behind the "3 new posts" button when they load again: the ones that were there,
  // and any that are newer than everything you had.
  const held = useRef(place && place.posts.length > 0 ? place : null);
  const isHeld = useCallback(
    (event: Event) =>
      held.current !== null &&
      (held.current.waiting.has(event.id) || event.created_at > held.current.newest),
    [],
  );
  const latest = useRef({ feed, oldest: Infinity, reloading });
  useLayoutEffect(() => {
    const oldest = cursor === null ? Infinity : (until ?? 0);
    latest.current = { feed, oldest: Math.min(oldest, place?.oldest ?? Infinity), reloading };
  });

  const viewerPubkey = secretKey ? publicKeyOf(secretKey) : (currentPubkey ?? null);
  const mentionedKey = view === "mentions" ? viewerPubkey : null;
  const canBookmark = Boolean(secretKey);
  const followSet = new Set(followingPubkeys ?? []);

  // Posts in the first load are never held back: there's nothing to read yet.
  const loaded = useRef(false);

  // The subscription below reads this, so that logging in doesn't start it again.
  const me = currentPubkey ?? undefined;
  const myKey = useRef(me);
  useEffect(() => {
    myKey.current = me;
  }, [me]);

  // A post you can see and where it was before the feed changed, to put it back there after.
  const anchor = useRef<Anchor | null>(null);

  // A post that expires above what you're reading mustn't move it either.
  const keepPlace = useCallback(() => {
    if (scrolledDown(list.current)) anchor.current ??= firstVisiblePost(list.current!);
  }, []);
  const all = useMemo(() => [...feed.shown, ...feed.waiting], [feed]);
  const now = useExpiryClock(all, keepPlace);
  const waiting = newPostCount({
    ...feed,
    waiting: feed.waiting.filter((p) => !isExpired(p, now) && !mutes.hides(p)),
  });

  // Set when you ask to see the new posts, to scroll up to them once they're on the page.
  const scrollUp = useRef(false);

  const showHeld = useCallback(() => {
    held.current = null;
    setFeed(showWaiting);
  }, []);

  const hasMoved = useCallback(() => {
    const isAt = (y: number) => Math.abs(window.scrollY - y) <= 1;
    // If the page got shorter, the browser can have moved you up to its new end.
    const end = document.documentElement.scrollHeight - window.innerHeight;
    if (
      scrolledTo.current !== null &&
      !isAt(scrolledTo.current) &&
      !isAt(Math.min(scrolledTo.current, end))
    ) {
      moved.current = true;
    }
    return moved.current;
  }, []);

  useLayoutEffect(() => {
    scrolledTo.current = window.scrollY;
  }, []);

  // When the pages are back: put the post you were reading where it was on the screen. If it's the
  // one that was hidden, use the next one that's still there. If the wait ended first, go as near
  // as we can, and then to that post once it's here. If you scroll meanwhile, leave you there.
  useLayoutEffect(() => {
    if (!returnTo.current || !list.current || placeLoading) return;
    if (hasMoved()) {
      returnTo.current = null;
      if (!scrolledDown(list.current)) showHeld();
      return;
    }
    const elements = new Map(postElements(list.current).map((post) => [post.dataset.id, post]));
    const target = returnTo.current.find(({ id }) => elements.has(id));
    const found = !reloading || target === returnTo.current[0];
    if (found) returnTo.current = null;
    else if (placeShown.current) return;
    placeShown.current = true;
    if (!target) return;
    // The nearest post so far can be one that was far above the screen, so bring it into view.
    const goal = found ? target.top : Math.max(0, target.top);
    const change = elements.get(target.id)!.getBoundingClientRect().top - goal;
    if (change !== 0) window.scrollBy(0, change);
    scrolledTo.current = window.scrollY;
    anchor.current = null;
  });

  // Runs after every change to the page, before the browser draws it.
  useLayoutEffect(() => {
    const element = list.current;
    const saved = anchor.current;
    anchor.current = null;
    if (!element) return;

    if (scrollUp.current) {
      scrollUp.current = false;
      returnTo.current = null;
      element.scrollIntoView({ block: "start" });
      // The button has gone, so keyboard and screen reader users carry on from the top.
      element.focus({ preventScroll: true });
      return;
    }

    // Your own post, a reply, or one that arrives late and older than the newest can still go in
    // above what you're reading. Not every browser keeps your place by itself (scroll anchoring),
    // so we do it, and `overflow-anchor: none` on the feed stops the ones that do from doing it too.
    if (!saved) return;
    const post = postElements(element).find((p) => p.dataset.id === saved.id);
    const change = post ? pageTop(post) - saved.top : 0;
    if (change === 0) return;
    const before = window.scrollY;
    window.scrollBy(0, change);
    if (scrolledTo.current !== null) scrolledTo.current += window.scrollY - before;
  });

  // Muting someone can take away posts above what you're reading, and unmuting brings them back.
  // So note your place first, then change the page, before the browser draws either.
  useLayoutEffect(() => {
    if (latestMutes === mutes) return;
    if (scrolledDown(list.current)) {
      const leaving = new Set(feed.shown.filter(latestMutes.hides).map((p) => p.id));
      anchor.current = firstVisiblePost(list.current!, leaving);
    }
    // The place has to be measured on the old page, so this can't be worked out while rendering.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMutes(latestMutes);
  }, [latestMutes, mutes, feed.shown]);

  // Scrolling back up to the top by hand shows what was waiting.
  useEffect(() => {
    function onScroll() {
      // While your place is loading there's no feed to be at the top of.
      if (returnTo.current && !list.current) return;
      if (!scrolledDown(list.current)) showHeld();
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [showHeld]);

  // Screen readers hear the count once posts stop arriving, not once for every post in a burst.
  // This remembers which waiting posts settled, not how many: after they're shown, a new burst
  // that passes the same number on its way up mustn't look settled.
  const [settled, setSettled] = useState<Event[] | null>(null);
  useEffect(() => {
    if (feed.waiting.length === 0) return;
    const timer = setTimeout(() => setSettled(feed.waiting), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [feed.waiting]);
  const announcement = waiting > 0 && settled === feed.waiting ? newPostsLabel(waiting) : "";

  function showNew() {
    scrollUp.current = true;
    showHeld();
  }

  // We have everything up to this time (in seconds), or 0 if the first load hasn't finished.
  // After a reconnect, only what came later is fetched. Feed gives each tag its own PostList,
  // so changing tag starts again from 0.
  const syncedTo = useRef(0);
  const visibility = useRef<string | null>(null);

  const visibleIdsRef = useRef<Set<string>>(new Set());
  const [visiblePostIds, setVisiblePostIds] = useState<string[]>([]);
  const hasIntersectionObserver =
    typeof window !== "undefined" && typeof window.IntersectionObserver === "function";

  const receiveProfile = useCallback((event: Event) => {
    if (event.kind !== PROFILE_KIND) return;
    const profile = parseProfile(event);
    if (!profile) return;
    setProfiles((current) => {
      const old = current[event.pubkey];
      if (old && old.createdAt >= profile.createdAt) return current;
      return { ...current, [event.pubkey]: profile };
    });
    setProfileEvents((current) => {
      const old = current[event.pubkey];
      if (old && old.created_at >= event.created_at) return current;
      return { ...current, [event.pubkey]: event };
    });
  }, []);

  // useRelay gives us a new relay after each reconnect, so this runs again and catches up.
  useEffect(() => {
    let caughtUp = false;
    let newest = syncedTo.current;
    let oldest = Infinity;
    let count = 0;

    // Kind 1 is a post, 1068 is a poll, 31922/31923 are NIP-52 calendar events,
    // 30023 is a NIP-23 long notice, and kind 0 is a profile.
    const filter: Filter = { kinds: FEED_KINDS, limit: PAGE_SIZE };
    // Live edits only. The saved profiles are fetched by author below.
    const profileFilter: Filter = { kinds: [PROFILE_KIND], limit: 0 };
    // Deletions (NIP-09). The relay has already removed deleted posts from what it sends, so
    // on the first load we only want new ones (limit 0 means "nothing saved, just live").
    const deletionFilter: Filter = { kinds: [DELETION_KIND], limit: 0 };
    if (tag) filter["#t"] = [tag];
    if (mentionedKey) {
      filter.kinds = [1];
      filter["#p"] = [mentionedKey];
    }
    if (onlyAuthor) filter.authors = profileFilter.authors = [onlyAuthor];
    const catchingUp = syncedTo.current > 0;
    if (!catchingUp && place && place.oldest > 0 && Number.isFinite(place.oldest)) {
      filter.since = place.oldest;
    }
    if (catchingUp) {
      // Catching up has no limit of 200, so we get as many missed posts as the relay allows.
      const since = Math.max(0, syncedTo.current - OVERLAP_SECONDS);
      filter.since = since;
      deletionFilter.since = since;
      delete deletionFilter.limit;
      delete filter.limit;
    }

    return subscribeToPosts(relay, [filter, profileFilter, deletionFilter], {
      ontimeout() {
        setAttempt((n) => n + 1);
      },
      // An unchanged version keeps the normal incremental catch-up on reconnect.
      onvisibility(version) {
        if (visibility.current !== null && visibility.current !== version) {
          const { feed, oldest, reloading } = latest.current;
          const goingBack = returnTo.current !== null;
          const scrolledAway = goingBack && hasMoved();
          if (place && goingBack && !(scrolledAway && list.current)) {
            // The last change is still loading, so the place saved for it is the one to go back to.
            savePlace({ ...place, moved: scrolledAway });
          } else {
            const showBy = place && reloading ? place.showBy : Date.now() + PLACE_WAIT_MS;
            savePlace(readingPlace(list.current, feed, { oldest, showBy }));
          }
          refresh();
        }
        visibility.current = version;
      },
      onevent(event) {
        if (event.kind === PROFILE_KIND) {
          receiveProfile(event);
          return;
        }
        // The relay accepts posts dated up to 15 minutes ahead. Using such a date as it is
        // would skip everything posted between now and then, so never go past the present.
        newest = Math.max(newest, Math.min(event.created_at, nowSeconds()));
        if (caughtUp) syncedTo.current = newest;

        if (event.kind === DELETION_KIND) {
          // Only if it's on the page: every deletion comes here, also for posts you don't have.
          const { shown } = latest.current.feed;
          if (removeDeleted(shown, event) !== shown) keepPlace();
          setFeed((current) => {
            const shown = removeDeleted(current.shown, event);
            const waiting = removeDeleted(current.waiting, event);
            return shown === current.shown && waiting === current.waiting
              ? current
              : { shown, waiting };
          });
          setBookmarkedExtraItems((current) => removeDeleted(current, event));
          return;
        }
        if (!caughtUp) {
          count++;
          oldest = Math.min(oldest, event.created_at);
        }
        // Skip calendar events whose start/end tags are missing, broken, or out of range.
        if (isCalendarKind(event.kind) && !parseCalendarEvent(event)) return;
        const reading = loaded.current && scrolledDown(list.current);
        const hold = reading || (!list.current && isHeld(event));
        // Several posts can arrive before the page changes: keep the first place we saw.
        if (reading && !anchor.current) anchor.current = firstVisiblePost(list.current!);
        setFeed((current) => receivePost(current, event, { hold, me: myKey.current }));
      },
      oneose() {
        // EOSE means all the saved posts have been sent. They come newest first, so if we
        // moved syncedTo before this and the connection dropped, we'd never ask for the
        // older ones.
        caughtUp = true;
        loaded.current = true;
        if (!catchingUp) setCursor({ oldest, count, since: filter.since });
        syncedTo.current = newest;
        setLoading(false);
      },
    });
  }, [
    relay,
    tag,
    mentionedKey,
    onlyAuthor,
    attempt,
    refresh,
    receiveProfile,
    place,
    savePlace,
    hasMoved,
    isHeld,
    keepPlace,
  ]);

  useEffect(() => {
    const button = loadButton.current;
    if (!button || paging !== "idle" || loadingOlder || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setPaging("loading");
      },
      { rootMargin: "0px 0px 300px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [until, paging, loadingOlder]);

  useEffect(() => {
    if (!place) return;
    const timer = setTimeout(() => setWaited(true), MODERATION_WAIT_MS);
    const showTimer = setTimeout(() => setTimeUp(true), Math.max(0, place.showBy - Date.now()));
    return () => {
      clearTimeout(timer);
      clearTimeout(showTimer);
    };
  }, [place]);

  useEffect(() => {
    if (until === null || !loadingOlder || holdOlder || !relay.connected) return;

    // Fetch the entire boundary second separately so ties cannot fill the older page.
    const filter: Filter = { kinds: FEED_KINDS, until };
    if (tag) filter["#t"] = [tag];
    if (mentionedKey) {
      filter.kinds = [1];
      filter["#p"] = [mentionedKey];
    }
    if (onlyAuthor) filter.authors = [onlyAuthor];
    const filters: Filter[] = [{ ...filter, since: until }];
    if (until > 0) {
      const older: Filter = { ...filter, until: until - 1, limit: pageSize ?? PAGE_SIZE };
      if (stopAt !== undefined) older.since = stopAt;
      filters.push(older);
    }

    const page: Event[] = [];
    const retry = () => {
      setPaging("error");
      setGaveUp(true);
    };
    return subscribeToPosts(relay, filters, {
      ontimeout: retry,
      onclose: retry,
      onevent(event) {
        page.push(event);
      },
      oneose() {
        const older = page.filter((event) => event.created_at < until);
        // An older page can move a reply that's above what you're reading.
        keepPlace();
        const behindButton = page.filter(isHeld);
        const rest = page.filter((event) => !isHeld(event));
        setFeed((current) =>
          behindButton.reduce(
            (feed, event) => receivePost(feed, event, { hold: true, me: myKey.current }),
            { ...current, shown: rest.reduce(addFeedItem, current.shown) },
          ),
        );
        const oldest = Math.min(...older.map((p) => p.created_at));
        setCursor({ oldest, count: older.length, since: stopAt });
        setPaging("idle");
      },
    });
  }, [
    relay,
    tag,
    mentionedKey,
    onlyAuthor,
    until,
    loadingOlder,
    holdOlder,
    pageSize,
    stopAt,
    keepPlace,
    isHeld,
  ]);

  useEffect(() => {
    if (!viewerPubkey || (loading && view !== "bookmarks")) return;
    const sub = relay.subscribe([{ kinds: [BOOKMARK_LIST_KIND], authors: [viewerPubkey] }], {
      onevent(event) {
        if (event.kind !== BOOKMARK_LIST_KIND || event.pubkey !== viewerPubkey) return;
        setBookmarkEvents((current) =>
          current.some((e) => e.id === event.id) ? current : [...current, event],
        );
      },
      oneose() {},
    });
    return () => sub.close();
  }, [relay, viewerPubkey, loading, view]);

  const activeBookmarkList = useMemo(
    () => (viewerPubkey ? selectNewestBookmarkList(bookmarkEvents, viewerPubkey) : null),
    [bookmarkEvents, viewerPubkey],
  );
  const { refs: bookmarkRefs, keys: bookmarkedKeys } = parseBookmarkList(activeBookmarkList);
  const bookmarkRefsSignature = bookmarkRefs.map(bookmarkKey).join("|");
  const bookmarksLoading =
    view === "bookmarks" &&
    Boolean(viewerPubkey) &&
    bookmarkRefs.length > 0 &&
    loadedBookmarksSig !== bookmarkRefsSignature;

  useEffect(() => {
    if (view !== "bookmarks" || !viewerPubkey || !bookmarkRefsSignature) return;
    const postIds: string[] = [];
    const calendarAuthors = new Set<string>();
    const calendarDTags = new Set<string>();
    const calendarKinds = new Set<number>();
    for (const entry of bookmarkRefsSignature.split("|")) {
      if (entry.startsWith("e:")) postIds.push(entry.slice(2));
      else if (entry.startsWith("a:")) {
        const [author, kindText, ...dParts] = entry.slice(2).split(":");
        const kind = Number(kindText);
        const dTag = dParts.join(":");
        if (author && isCalendarKind(kind)) {
          calendarAuthors.add(author);
          calendarKinds.add(kind);
          calendarDTags.add(dTag);
        }
      }
    }
    const filters: Filter[] = [];
    if (postIds.length > 0) filters.push({ kinds: [POST_KIND], ids: postIds });
    if (calendarAuthors.size > 0 && calendarKinds.size > 0) {
      filters.push({
        kinds: [...calendarKinds],
        authors: [...calendarAuthors],
        "#d": [...calendarDTags],
      });
    }
    if (filters.length === 0) return;
    let active = true;
    const sub = relay.subscribe(filters, {
      onevent(event) {
        if (active) setBookmarkedExtraItems((current) => upsertFeedItem(current, event));
      },
      oneose() {
        if (active) setLoadedBookmarksSig(bookmarkRefsSignature);
      },
    });
    return () => {
      active = false;
      sub.close();
    };
  }, [relay, view, viewerPubkey, bookmarkRefsSignature]);

  const activeKind1Ids = useMemo(() => {
    const source =
      view === "bookmarks"
        ? (() => {
            const candidateMap = new Map<string, Event>();
            for (const item of items) candidateMap.set(item.id, item);
            for (const extra of bookmarkedExtraItems) candidateMap.set(extra.id, extra);
            return resolveBookmarkedItems([...candidateMap.values()], activeBookmarkList);
          })()
        : items;
    const ids: string[] = [];
    for (const item of source) {
      if (item.kind === POST_KIND) ids.push(item.id);
    }
    return ids;
  }, [view, items, bookmarkedExtraItems, activeBookmarkList]);

  const effectiveVisibleIds = useMemo(() => {
    if (hasIntersectionObserver) return visiblePostIds;
    return activeKind1Ids.length <= MAX_REACTION_BATCH_IDS
      ? activeKind1Ids
      : activeKind1Ids.slice(-MAX_REACTION_BATCH_IDS);
  }, [hasIntersectionObserver, visiblePostIds, activeKind1Ids]);

  useEffect(() => {
    if (!hasIntersectionObserver) return;
    const container = view === "bookmarks" ? bookmarksList.current : list.current;
    if (!container) {
      visibleIdsRef.current = new Set();
      setVisiblePostIds((current) => (current.length === 0 ? current : []));
      return;
    }

    const allowed = new Set(activeKind1Ids);
    const intersecting = new Set<string>();
    for (const id of visibleIdsRef.current) {
      if (allowed.has(id)) intersecting.add(id);
    }
    visibleIdsRef.current = intersecting;
    setVisiblePostIds((current) => {
      const next = [...intersecting];
      if (current.length === next.length && current.every((id, i) => id === next[i])) {
        return current;
      }
      return next;
    });

    const observer = new window.IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement | undefined)?.dataset?.id;
          if (!id || !allowed.has(id)) continue;
          if (entry.isIntersecting) {
            if (!intersecting.has(id)) {
              intersecting.add(id);
              changed = true;
            }
          } else if (intersecting.delete(id)) {
            changed = true;
          }
        }
        if (changed) {
          visibleIdsRef.current = intersecting;
          setVisiblePostIds([...intersecting]);
        }
      },
      { rootMargin: "300px 0px 300px 0px" },
    );

    for (const el of postElements(container)) {
      const id = el.dataset.id;
      if (id && allowed.has(id)) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [view, loading, bookmarksLoading, activeKind1Ids, hasIntersectionObserver]);

  const { likesFor, toggleLike } = useLikes(
    reactionsPaused ? null : relay,
    activeKind1Ids,
    secretKey,
    effectiveVisibleIds,
  );

  // A kind-0 profile is replaceable, so one author takes at most one result.
  // Keep only one history lookup open, even when paging through a large feed.
  const requestProfiles = useRef<(events: Event[]) => void>(() => {});
  useEffect(() => {
    const requested = new Set<string>();
    const pending: string[] = [];
    let close: (() => void) | undefined;

    function next() {
      if (close || !pending.length || !relay.connected) return;
      const authors = pending.splice(0, pageSize ?? 1);
      function finish() {
        close?.();
        close = undefined;
        next();
      }
      function failed() {
        // Let the next feed change retry this batch without immediately looping.
        for (const author of authors) requested.delete(author);
        finish();
      }
      close = subscribeToPosts(relay, [{ kinds: [PROFILE_KIND], authors }], {
        onevent: receiveProfile,
        oneose: finish,
        ontimeout: failed,
        onclose: failed,
      });
    }

    requestProfiles.current = (events) => {
      for (const { pubkey } of events) {
        if (requested.has(pubkey)) continue;
        requested.add(pubkey);
        pending.push(pubkey);
      }
      next();
    };
    return () => close?.();
  }, [relay, pageSize, receiveProfile]);

  useEffect(() => {
    requestProfiles.current([...items, ...bookmarkedExtraItems]);
  }, [relay, pageSize, items, bookmarkedExtraItems]);

  function toggleThread(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function updateBookmarks(target: BookmarkRef) {
    if (!secretKey || !viewerPubkey) return;
    const signed = buildSignedBookmarkList(activeBookmarkList, target, secretKey);
    await relay.publish(signed);
    setBookmarkEvents((current) =>
      current.some((e) => e.id === signed.id) ? current : [...current, signed],
    );
  }

  async function togglePostBookmark(post: Event) {
    await updateBookmarks(bookmarkRefForEvent(post));
  }

  async function toggleCalendarBookmark(calendarEvent: CalendarEvent) {
    await updateBookmarks(bookmarkRefForCalendarEvent(calendarEvent));
  }

  const muteFor = (event: Event) =>
    secretKey && event.pubkey !== viewerPubkey ? onMute : undefined;

  if (view === "bookmarks") {
    const publicNote = <p className="muted">Bookmarks are saved as public relay events.</p>;
    if (!viewerPubkey) {
      return (
        <div>
          {publicNote}
          <p className="muted">Log in to view your bookmarks.</p>
        </div>
      );
    }
    const candidateMap = new Map<string, Event>();
    for (const item of items) candidateMap.set(item.id, item);
    for (const extra of bookmarkedExtraItems) candidateMap.set(extra.id, extra);
    const savedItems = resolveBookmarkedItems([...candidateMap.values()], activeBookmarkList);
    const bookmarkedItems = savedItems.filter((item) => !mutes.hides(item));
    if (bookmarksLoading && bookmarkedItems.length === 0) {
      return (
        <div>
          {publicNote}
          <p className="muted">Loading bookmarks…</p>
        </div>
      );
    }
    if (bookmarkedItems.length === 0) {
      return (
        <div>
          {publicNote}
          <p className="muted">
            {savedItems.length > 0
              ? "You've muted everything you bookmarked."
              : "No bookmarked posts or events yet."}
          </p>
        </div>
      );
    }
    return (
      <section className="feed" aria-label="Bookmarks" ref={bookmarksList}>
        {publicNote}
        {bookmarkedItems.map((event) => {
          const calendarEvent = parseCalendarEvent(event);
          if (calendarEvent) {
            const canEdit = Boolean(canCreateEvents && currentPubkey === event.pubkey);
            const ref = bookmarkRefForCalendarEvent(calendarEvent);
            return (
              <EventCard
                key={`${event.pubkey}:${event.kind}:${calendarEvent.dTag}`}
                event={calendarEvent}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                canEdit={canEdit}
                onEdit={onEditEvent}
                canBookmark={canBookmark}
                bookmarkedByMe={bookmarkedKeys.has(bookmarkKey(ref))}
                onBookmark={toggleCalendarBookmark}
              >
                {secretKey && (
                  <Report post={event} relay={relay} secretKey={secretKey} label="Report event" />
                )}
                {secretKey && profileEvents[event.pubkey] && (
                  <Report
                    post={profileEvents[event.pubkey]}
                    relay={relay}
                    secretKey={secretKey}
                    label="Report profile"
                  />
                )}
              </EventCard>
            );
          }
          const { likeCount, likedByMe } = likesFor(event);
          const ref = bookmarkRefForEvent(event);
          return (
            <div key={`${event.id}:${viewerPubkey ?? ""}`}>
              <Post
                handles={handles}
                event={event}
                relayUrl={relay.url}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                postedByHandle={postedByHandleOf(event, handles)}
                likeCount={likeCount}
                likedByMe={likedByMe}
                canLike={Boolean(secretKey)}
                onLike={toggleLike}
                canBookmark={canBookmark}
                bookmarkedByMe={bookmarkedKeys.has(bookmarkKey(ref))}
                onBookmark={togglePostBookmark}
                canFollow={Boolean(secretKey && onToggleFollow && viewerPubkey !== event.pubkey)}
                isFollowing={followSet.has(event.pubkey)}
                onToggleFollow={onToggleFollow}
                onMute={muteFor(event)}
              >
                {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
              </Post>
            </div>
          );
        })}
      </section>
    );
  }

  if (loading || placeLoading) {
    // As tall as the feed was, so the page can't scroll away from your place meanwhile.
    return (
      <div style={{ minHeight: place?.height }}>
        <p className="muted feed-loading">Loading posts…</p>
      </div>
    );
  }
  // Only notes participate in threads. Keep calendar cards in their original feed positions.
  const groups = hideExpired(
    groupThreads(items.filter((item) => item.kind === 1)),
    now,
    replyingTo,
  );
  const others = items.filter((item) => item.kind !== 1 && !isExpired(item, now));
  if (groups.length === 0 && others.length === 0 && waiting === 0 && until === null)
    return (
      <p className="muted">
        {feed.shown.some((p) => mutes.hides(p) && !isExpired(p, now))
          ? "You've muted everything here."
          : mentionedKey
            ? "No mentions yet."
            : onlyAuthor
              ? "No posts yet."
              : "No posts yet. Say hello!"}
      </p>
    );

  const mutedIds = new Set(feed.shown.filter(mutes.hides).map((p) => p.id));
  const drafts = restore();
  const threads = new Map(groups.map((rows) => [rows[0].event.id, rows]));

  return (
    <>
      {/* No height of its own, so showing the button doesn't move the posts. */}
      <div className="new-posts">
        {waiting > 0 && (
          <button type="button" onClick={showNew}>
            <span aria-hidden="true">↑ </span>
            {newPostsLabel(waiting)}
          </button>
        )}
      </div>
      <p className="visually-hidden" role="status">
        {announcement}
      </p>
      <section
        className="feed"
        aria-label="Posts"
        ref={list}
        tabIndex={-1}
        // Until every page is back, stay as tall as before so there's room to scroll to your place.
        style={reloading && place.height > 0 ? { minHeight: place.height } : undefined}
      >
        {/* Keep posts as keyed siblings so a late parent can move a post without remounting its composer. */}
        {items.flatMap((event) => {
          if (event.kind === NOTICE_KIND) {
            if (isExpired(event, now)) return [];
            const expiry = expiresAt(event);
            return (
              <Post
                handles={handles}
                key={replacementAddress(event)}
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                postedByHandle={postedByHandleOf(event, handles)}
                expiry={expiry === null ? undefined : expiryLabel(expiry, now)}
                noticeEditor={
                  secretKey && viewerPubkey === event.pubkey
                    ? {
                        secretKey,
                        connected: connected ?? relay.connected,
                        publish: publishPost ?? ((notice) => relay.publish(notice)),
                      }
                    : undefined
                }
                onMute={muteFor(event)}
              >
                {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
              </Post>
            );
          }
          if (event.kind === POLL_KIND) {
            const poll = parsePoll(event);
            if (!poll || isExpired(event, now)) return [];
            const expiry = expiresAt(event);
            return (
              <Post
                handles={handles}
                key={event.id}
                event={event}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                postedByHandle={postedByHandleOf(event, handles)}
                expiry={expiry === null ? undefined : expiryLabel(expiry, now)}
                pollContent={
                  <PollCard
                    poll={poll}
                    relay={relay}
                    connected={connected ?? relay.connected}
                    secretKey={secretKey}
                    pubkey={viewerPubkey ?? undefined}
                  />
                }
                onMute={muteFor(event)}
              >
                {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
              </Post>
            );
          }
          const calendarEvent = parseCalendarEvent(event);
          if (calendarEvent) {
            if (isExpired(event, now)) return [];
            const canEdit = Boolean(canCreateEvents && currentPubkey === event.pubkey);
            const ref = bookmarkRefForCalendarEvent(calendarEvent);
            return (
              <EventCard
                key={`${event.pubkey}:${event.kind}:${calendarEvent.dTag}`}
                event={calendarEvent}
                secretKey={secretKey}
                profile={profiles[event.pubkey]}
                handle={handles.get(event.pubkey)}
                canEdit={canEdit}
                onEdit={onEditEvent}
                canBookmark={canBookmark}
                bookmarkedByMe={bookmarkedKeys.has(bookmarkKey(ref))}
                onBookmark={toggleCalendarBookmark}
              >
                {secretKey && (
                  <Report post={event} relay={relay} secretKey={secretKey} label="Report event" />
                )}
                {secretKey && profileEvents[event.pubkey] && (
                  <Report
                    post={profileEvents[event.pubkey]}
                    relay={relay}
                    secretKey={secretKey}
                    label="Report profile"
                  />
                )}
              </EventCard>
            );
          }
          const rows = threads.get(event.id);
          if (!rows) return [];
          const rootId = rows[0].event.id;
          const expanded = !collapsed.has(rootId);
          const count = rows.slice(1).filter((row) => !row.expired).length;
          return rows.map(({ event, depth, parent, missing, expired }) => {
            const author =
              parent &&
              (profiles[parent.pubkey]?.name ||
                handles.get(parent.pubkey) ||
                shortKey(parent.pubkey));
            const { likeCount, likedByMe } = likesFor(event);
            const ref = bookmarkRefForEvent(event);
            const expiry = expiresAt(event);
            const showReplies = depth === 0 && count > 0 && (
              <button
                type="button"
                className="link"
                aria-expanded={expanded}
                onClick={() => toggleThread(rootId)}
              >
                {expanded ? "Hide" : "Show"} {count} {count === 1 ? "reply" : "replies"}
              </button>
            );
            return (
              <div
                key={`${event.id}:${viewerPubkey ?? ""}`}
                hidden={depth > 0 && !expanded}
                className={depth ? "thread-reply" : undefined}
                style={{ marginInlineStart: Math.min(depth, 3) * 12 }}
              >
                {expired ? (
                  <article className="post expired-post" data-id={event.id}>
                    <p>This post has expired</p>
                    {showReplies}
                  </article>
                ) : (
                  <Post
                    handles={handles}
                    event={event}
                    relayUrl={relay.url}
                    expiry={expiry === null ? undefined : expiryLabel(expiry, now)}
                    profile={profiles[event.pubkey]}
                    handle={handles.get(event.pubkey)}
                    postedByHandle={postedByHandleOf(event, handles)}
                    likeCount={likeCount}
                    likedByMe={likedByMe}
                    canLike={Boolean(secretKey)}
                    onLike={toggleLike}
                    canBookmark={canBookmark}
                    bookmarkedByMe={bookmarkedKeys.has(bookmarkKey(ref))}
                    onBookmark={togglePostBookmark}
                    canFollow={Boolean(
                      secretKey && onToggleFollow && viewerPubkey !== event.pubkey,
                    )}
                    isFollowing={followSet.has(event.pubkey)}
                    onToggleFollow={onToggleFollow}
                    onMute={muteFor(event)}
                    context={
                      missing
                        ? mutedIds.has(parseThread(event.tags)?.parentId ?? "")
                          ? "In reply to a post you muted"
                          : "In reply to a post outside this feed"
                        : parent && isExpired(parent, now)
                          ? "↳ Replying to an expired post"
                          : author
                            ? "↳ Replying to " + author
                            : undefined
                    }
                  >
                    <div className="reply-actions">
                      {secretKey && (
                        <Reply
                          handles={handles}
                          relay={relay}
                          connected={connected ?? relay.connected}
                          publishPost={publishPost}
                          secretKey={secretKey}
                          event={event}
                          initial={drafts.get(event.id)}
                          save={save}
                          onOpen={() => {
                            if (!expanded) toggleThread(rootId);
                            setReplyingTo((ids) => new Set(ids).add(event.id));
                          }}
                          onClose={() => {
                            discard(event.id);
                            setReplyingTo(
                              (ids) => new Set([...ids].filter((id) => id !== event.id)),
                            );
                          }}
                        />
                      )}
                      {showReplies}
                      {secretKey && currentPubkey === event.pubkey && (
                        <Delete post={event} relay={relay} secretKey={secretKey} />
                      )}
                    </div>
                    {currentPubkey === event.pubkey && (
                      <RelayStatus event={event} onRetry={onRetry} />
                    )}
                    {secretKey && <Report post={event} relay={relay} secretKey={secretKey} />}
                    {secretKey && profileEvents[event.pubkey] && (
                      <Report
                        post={profileEvents[event.pubkey]}
                        relay={relay}
                        secretKey={secretKey}
                        label="Report profile"
                      />
                    )}
                  </Post>
                )}
              </div>
            );
          });
        })}
        {until !== null && (
          <button
            ref={loadButton}
            className="load-older"
            type="button"
            disabled={loadingOlder || !relay.connected}
            onClick={() => setPaging("loading")}
          >
            {loadingOlder
              ? "Loading older posts…"
              : paging === "error"
                ? "Retry loading older posts"
                : "Load older posts"}
          </button>
        )}
      </section>
    </>
  );
}

function Reply({
  event,
  initial,
  save,
  onOpen,
  onClose,
  ...props
}: React.ComponentProps<typeof Composer> & {
  event: Event;
  initial?: ReplyDraft;
  save: (id: string, draft: ReplyDraft) => void;
  onOpen: () => void;
  onClose: () => void;
}) {
  const [open, setOpen] = useState(initial !== undefined);
  const [draft, setDraft] = useState(initial);
  const saveDraft = useCallback((value: ReplyDraft) => save(event.id, value), [save, event.id]);
  if (open) {
    const close = () => {
      setOpen(false);
      setDraft(undefined);
      onClose();
    };
    return (
      <Composer {...props} reply={{ parent: event, close, initial: draft, save: saveDraft }} />
    );
  }
  return (
    <button
      type="button"
      className="link"
      onClick={() => {
        onOpen();
        setOpen(true);
      }}
    >
      Reply
    </button>
  );
}
