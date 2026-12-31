import { describe, expect, it } from "vitest";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import {
  buildApprovalEvent,
  buildCommunityEvent,
  buildCommunityPostEvent,
  isValidApproval,
  parseCommunity,
  partitionClubPosts,
  upsertCommunity,
} from "../src/lib/communities";

describe("NIP-72 community helpers", () => {
  const clubKey = generateSecretKey();
  const clubPub = getPublicKey(clubKey);
  const otherClubKey = generateSecretKey();
  const mod1Key = generateSecretKey();
  const mod1Pub = getPublicKey(mod1Key);
  const mod2Key = generateSecretKey();
  const mod2Pub = getPublicKey(mod2Key);
  const studentKey = generateSecretKey();
  const studentPub = getPublicKey(studentKey);
  const bystanderPub = getPublicKey(generateSecretKey());

  it("parses 34550 and keeps the newest version when moderators change", () => {
    const v1 = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics", description: "Bots", moderators: [mod1Pub] },
      1000,
    );
    const v2 = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics", description: "Bots", moderators: [mod2Pub] },
      1010,
    );

    let map = upsertCommunity(new Map(), v1);
    map = upsertCommunity(map, v2);
    map = upsertCommunity(map, v1);

    const club = map.get(`34550:${clubPub}:robotics`);
    expect(club).toBeDefined();
    expect(club!.moderators).toEqual([mod2Pub]);
  });

  it("shows pending posts only to author and current moderators, and approved posts to all", () => {
    const clubEvent = buildCommunityEvent(
      clubKey,
      { d: "robotics", name: "Robotics", description: "", moderators: [mod1Pub] },
      1000,
    );
    const club = parseCommunity(clubEvent)!;
    const post = buildCommunityPostEvent(studentKey, club, "Build night at 7pm", 1001);

    expect(partitionClubPosts(club, [post], [], bystanderPub)).toEqual({
      approved: [],
      pendingForMod: [],
      pendingForAuthor: [],
    });
    expect(partitionClubPosts(club, [post], [], studentPub).pendingForAuthor).toEqual([post]);
    expect(partitionClubPosts(club, [post], [], mod1Pub).pendingForMod).toEqual([post]);

    const bogusApproval = buildApprovalEvent(mod2Key, club, post, 1002);
    expect(isValidApproval(bogusApproval, club, post)).toBe(false);
    expect(partitionClubPosts(club, [post], [bogusApproval], bystanderPub).approved).toEqual([]);

    const approval = buildApprovalEvent(mod1Key, club, post, 1003);
    expect(isValidApproval(approval, club, post)).toBe(true);
    expect(partitionClubPosts(club, [post], [approval], bystanderPub).approved).toEqual([post]);

    const updatedClub = parseCommunity(
      buildCommunityEvent(
        clubKey,
        { d: "robotics", name: "Robotics", description: "", moderators: [mod2Pub] },
        1004,
      ),
    )!;
    expect(isValidApproval(approval, updatedClub, post)).toBe(false);
    expect(partitionClubPosts(updatedClub, [post], [approval], bystanderPub).approved).toEqual([]);
  });

  it("ignores cross-club approvals for posts targeting another club", () => {
    const clubA = parseCommunity(
      buildCommunityEvent(
        clubKey,
        { d: "robotics", name: "Robotics", description: "", moderators: [mod1Pub] },
        1000,
      ),
    )!;
    const clubB = parseCommunity(
      buildCommunityEvent(
        otherClubKey,
        { d: "music", name: "Music", description: "", moderators: [mod2Pub] },
        1000,
      ),
    )!;

    const postForB = buildCommunityPostEvent(studentKey, clubB, "Jam session", 1001);
    const crossApproval = buildApprovalEvent(mod1Key, clubA, postForB, 1002);
    expect(isValidApproval(crossApproval, clubA, postForB)).toBe(false);
  });
});
