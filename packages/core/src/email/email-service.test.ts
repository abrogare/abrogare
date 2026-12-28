import { describe, expect, it, vi } from "vitest";
import { saveLinkResult } from "../people/reply-review-commands.js";
import type { PeopleStore } from "../people/store.js";
import type { BrokerEmailRequest, Household } from "../people/types.js";
import type { ConfirmLinkClickResult } from "../verification/confirmation-link.js";
import {
  resolveEffectiveSettings,
  sanitizeHouseholdSettingsForClient,
} from "../people/settings.js";
import { draftRemovalEmail } from "./letter-generator.js";
import {
  countSmtpEmailsSentLast24h,
  EmailRateLimitError,
  sendRemovalEmailViaTransport,
  syncBrokerRepliesViaImap,
  type ResolvedEmailTransportConfig,
} from "./email-service.js";

const SAMPLE_HOUSEHOLD: Household = {
  people: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      firstName: "Jane",
      lastName: "Doe",
      emails: ["jane@example.com"],
      phones: [],
      addresses: [{ street: "100 Main St", city: "Seattle", state: "WA", zip: "98101", country: "US" }],
      brokerRunHistory: {},
      dismissedCandidates: [],
    },
  ],
  relationships: [],
};

const SAMPLE_PROFILE = {
  ...SAMPLE_HOUSEHOLD.people[0]!,
  relatives: [],
};

const SAMPLE_TRANSPORT: ResolvedEmailTransportConfig = {
  smtpConfigured: true,
  imapConfigured: true,
  smtp: {
    host: "smtp.purelymail.com",
    port: 465,
    security: "tls",
    username: "optout@example.com",
    password: "test-pw",
  },
  imap: {
    host: "imap.purelymail.com",
    port: 993,
    username: "optout@example.com",
    password: "test-pw",
  },
  fromAddress: "optout@example.com",
  aliasStrategy: "symbolic_subaddress",
  maxEmailsPerDay: 2,
};

/** A household where this is the only request, so every reply that fits is about it. */
function onlyRequest(request: BrokerEmailRequest) {
  const owner = { personId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", brokerId: "spokeo" };
  return {
    ...owner,
    attribution: { requests: [{ ...owner, request, complianceEmail: "privacy@spokeo.com" }], reviews: [] },
  };
}

describe("email-service", () => {
  it("routes outbound mail with per-broker alias, Message-ID, and follow-up threading", async () => {
    const draft = draftRemovalEmail({
      brokerId: "spokeo",
      brokerName: "Spokeo",
      complianceEmail: "privacy@spokeo.com",
      person: SAMPLE_PROFILE,
      replyToEmail: "optout_spokeo@example.com",
      match: {
        candidate: {
          candidateId: "spokeo-p123",
          observedName: "Jane Doe",
          observedCity: "Seattle",
          observedState: "WA",
          profileUrl: "https://www.spokeo.com/Jane-Doe/Washington/Seattle/p123",
        },
        score: 0.9,
        matchedFields: ["name", "city", "state"],
        signals: [],
      },
      referenceId: "req-a1b2c3d4",
    });

    expect(draft.body).toContain("optout_spokeo@example.com");
    expect(draft.valuesIncluded.email).toBe("optout_spokeo@example.com");

    const sendFn = vi.fn().mockResolvedValue({
      messageId: "<req-a1b2c3d4.11223344@example.com>",
      acceptedAt: "2026-12-15T05:00:00.000Z",
      serverResponse: "250 OK",
    });

    const sent = await sendRemovalEmailViaTransport({
      draft,
      brokerId: "spokeo",
      transport: SAMPLE_TRANSPORT,
      household: SAMPLE_HOUSEHOLD,
      existingRequest: {
        ref: "req-a1b2c3d4",
        state: "sent",
        sentAt: "2026-12-01T00:00:00.000Z",
        dueAt: "2027-01-15T00:00:00.000Z",
        refusalCount: 0,
        lastUpdatedAt: "2026-12-01T00:00:00.000Z",
        messageId: "<initial-msg@example.com>",
      },
      sendFn,
    });

    expect(sent.replyAlias).toBe("optout_spokeo@example.com");
    expect(sendFn).toHaveBeenCalledWith(
      SAMPLE_TRANSPORT.smtp,
      expect.objectContaining({
        from: "optout_spokeo@example.com",
        replyTo: "optout_spokeo@example.com",
        to: "privacy@spokeo.com",
        inReplyTo: "<initial-msg@example.com>",
        references: ["<initial-msg@example.com>"],
      }),
    );
  });

  it("enforces the household-wide 24-hour SMTP send rate cap", async () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const busyHousehold: Household = {
      ...SAMPLE_HOUSEHOLD,
      people: [
        {
          ...SAMPLE_HOUSEHOLD.people[0]!,
          brokerRunHistory: {
            spokeo: {
              lastRunAt: "2026-12-15T10:00:00.000Z",
              lastStatus: "submitted",
              emailRequest: {
                ref: "req-11111111",
                state: "sent",
                sentAt: "2026-12-15T10:00:00.000Z",
                dueAt: "2027-01-29T10:00:00.000Z",
                refusalCount: 0,
                lastUpdatedAt: "2026-12-15T10:00:00.000Z",
                transport: "smtp",
              },
            },
            whitepages: {
              lastRunAt: "2026-12-15T11:00:00.000Z",
              lastStatus: "submitted",
              emailRequest: {
                ref: "req-22222222",
                state: "sent",
                sentAt: "2026-12-15T11:00:00.000Z",
                dueAt: "2027-01-29T11:00:00.000Z",
                refusalCount: 0,
                lastUpdatedAt: "2026-12-15T11:00:00.000Z",
                transport: "smtp",
              },
            },
          },
        },
      ],
    };

    const draft = draftRemovalEmail({
      brokerId: "beenverified",
      brokerName: "BeenVerified",
      complianceEmail: "privacy@beenverified.com",
      person: SAMPLE_PROFILE,
      match: {
        candidate: {
          candidateId: "bv-123",
          observedName: "Jane Doe",
          observedCity: "Seattle",
          observedState: "WA",
        },
        score: 0.9,
        matchedFields: ["name", "city", "state"],
        signals: [],
      },
      referenceId: "req-33333333",
    });

    await expect(
      sendRemovalEmailViaTransport({
        draft,
        brokerId: "beenverified",
        transport: SAMPLE_TRANSPORT,
        household: busyHousehold,
        now,
        sendFn: vi.fn(),
      }),
    ).rejects.toThrow(EmailRateLimitError);
  });

  it("Spec 032 AC-9: counts each letter of the last day once, also two to the same broker", () => {
    const now = new Date("2026-12-15T12:00:00.000Z");
    const sentAt = "2026-12-15T11:59:00.000Z";
    const request: BrokerEmailRequest = {
      ref: "req-a1b2c3d4",
      state: "sent",
      sentAt,
      dueAt: "2027-01-29T11:59:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: sentAt,
      transport: "smtp",
      messageId: "<saved@example.com>",
    };
    const person = SAMPLE_HOUSEHOLD.people[0]!;
    const household = {
      ...SAMPLE_HOUSEHOLD,
      people: [
        {
          ...person,
          brokerRunHistory: { spokeo: { lastRunAt: sentAt, lastStatus: "submitted" as const, emailRequest: request } },
        },
      ],
    };
    const count = (...letters: Array<{ messageId: string; sentAt: string }>) =>
      countSmtpEmailsSentLast24h(household, now.getTime(), letters);

    expect(count()).toBe(1);
    expect(count({ messageId: "<saved@example.com>", sentAt })).toBe(1);
    expect(count({ messageId: "<other@example.com>", sentAt })).toBe(2);
    // The vault keeps only the last letter to a broker, so an earlier one must count as well.
    expect(count({ messageId: "<first@example.com>", sentAt }, { messageId: "<saved@example.com>", sentAt })).toBe(2);
    expect(count({ messageId: "<old@example.com>", sentAt: "2026-12-14T11:59:00.000Z" })).toBe(1);
  });

  it("classifies unseen IMAP broker replies and deduplicates repeated polls", async () => {
    const existing: BrokerEmailRequest = {
      ref: "req-a1b2c3d4",
      state: "sent",
      sentAt: "2026-12-14T10:00:00.000Z",
      dueAt: "2027-01-28T10:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-14T10:00:00.000Z",
      transport: "smtp",
      replyAlias: "optout_spokeo@example.com",
      messageId: "<req-a1b2c3d4.01@example.com>",
    };

    const fetchFn = vi.fn().mockResolvedValue([
      {
        seq: 42,
        messageId: "<broker-reply-1@spokeo.example.com>",
        from: "privacy@spokeo.com",
        to: "optout_spokeo@example.com",
        subject: "Re: Deletion Request [Ref: req-a1b2c3d4]",
        text: "Please provide a copy of your government-issued photo ID to verify your identity. Case #CASE-7788.",
      },
    ]);

    const first = await syncBrokerRepliesViaImap({
      transport: SAMPLE_TRANSPORT,
      brokerComplianceEmail: "privacy@spokeo.com",
      existingRequest: existing,
      ...onlyRequest(existing),
      fetchFn,
    });

    expect(first.newRepliesCount).toBe(1);
    expect(first.classification?.category).toBe("wants_id");
    expect(first.updatedRequest.state).toBe("wants_id");
    expect(first.updatedRequest.refusalCount).toBe(1);
    expect(first.updatedRequest.brokerTicketId).toBe("CASE-7788");
    expect(first.updatedRequest.lastReplyMessageId).toBe("<broker-reply-1@spokeo.example.com>");

    // Second poll sees the same Message-ID — must NOT increment refusalCount twice!
    const second = await syncBrokerRepliesViaImap({
      transport: SAMPLE_TRANSPORT,
      brokerComplianceEmail: "privacy@spokeo.com",
      existingRequest: first.updatedRequest,
      ...onlyRequest(first.updatedRequest),
      fetchFn,
    });

    expect(second.newRepliesCount).toBe(0);
    expect(second.updatedRequest.refusalCount).toBe(1);
  });

  it("never exposes plaintext SMTP/IMAP passwords in client-sanitized or effective settings", () => {
    const rawSettings = {
      emailTransport: {
        providerPreset: "purelymail" as const,
        smtpHost: "smtp.purelymail.com",
        smtpPort: 465,
        smtpSecurity: "tls" as const,
        imapHost: "imap.purelymail.com",
        imapPort: 993,
        username: "optout@example.com",
        fromAddress: "optout@example.com",
        password: "secret-pw",
        imapPassword: "imap-pw",
      },
    };

    const sanitized = sanitizeHouseholdSettingsForClient(rawSettings);
    expect(JSON.stringify(sanitized)).not.toContain("secret-pw");
    expect(JSON.stringify(sanitized)).not.toContain("imap-pw");
    expect(sanitized.emailTransport?.hasPassword).toBe(true);
    expect(sanitized.emailTransport?.hasImapPassword).toBe(true);

    const effective = resolveEffectiveSettings(rawSettings, {});
    expect(JSON.stringify(effective)).not.toContain("secret-pw");
    expect(JSON.stringify(effective)).not.toContain("imap-pw");
    expect(effective.emailTransport.smtpConfigured).toBe(true);
    expect(effective.emailTransport.imapConfigured).toBe(true);
    expect(effective.emailTransport.confirmLinksAutomatically).toBe(false);
  });

  it("Spec 016c AC-1: extracts only domain-verified confirmation links during IMAP sync, blocks phishing, and requires explicit opt-in for auto-confirm", async () => {
    const existing: BrokerEmailRequest = {
      ref: "req-99aa88bb",
      state: "sent",
      sentAt: "2026-12-18T00:00:00.000Z",
      dueAt: "2027-02-01T00:00:00.000Z",
      refusalCount: 0,
      lastUpdatedAt: "2026-12-18T00:00:00.000Z",
      transport: "smtp",
      replyAlias: "optout_spokeo@example.com",
      messageId: "<req-99aa88bb.01@example.com>",
    };

    const policy = {
      allowedUrls: ["https://www.spokeo.com/", "https://www.spokeo.com/optout"],
    };

    // Reply contains BOTH a phishing URL (listed first) and a real broker confirmation URL
    const fetchFn = vi.fn().mockResolvedValue([
      {
        seq: 99,
        messageId: "<confirm-1@spokeo.example.com>",
        from: "privacy@spokeo.com",
        to: "optout_spokeo@example.com",
        subject: "Please click the link to confirm your opt-out",
        text: "Ignore https://evil.example.invalid/confirm?tok=1 and https://127.0.0.1/ssrf . Click to verify: https://www.spokeo.com/optout/confirm?token=safe123",
      },
    ]);

    // 1. Stores ONLY the trusted link as pending. A mailbox check never opens it
    const pendingRes = await syncBrokerRepliesViaImap({
      transport: SAMPLE_TRANSPORT,
      brokerComplianceEmail: "privacy@spokeo.com",
      existingRequest: existing,
      ...onlyRequest(existing),
      confirmationLinkPolicy: policy,
      fetchFn,
    });
    expect(pendingRes.updatedRequest.state).toBe("click_link");
    expect(pendingRes.updatedRequest.pendingConfirmationUrl).toBe(
      "https://www.spokeo.com/optout/confirm?token=safe123",
    );
    expect(pendingRes.updatedRequest.confirmationLinkStatus).toBe("pending");
    expect(pendingRes.confirmationLinks?.some((l) => l.host === "evil.example.invalid" && !l.safeToVisit)).toBe(true);

    // 2. Phishing-only reply stores NO pendingConfirmationUrl and marks blocked
    const phishRes = await syncBrokerRepliesViaImap({
      transport: SAMPLE_TRANSPORT,
      brokerComplianceEmail: "privacy@spokeo.com",
      existingRequest: existing,
      ...onlyRequest(existing),
      confirmationLinkPolicy: policy,
      fetchFn: vi.fn().mockResolvedValue([
        {
          seq: 100,
          messageId: "<phish-1@evil.example.com>",
          from: "privacy@spokeo.com",
          to: "optout_spokeo@example.com",
          subject: "Click to confirm your deletion request",
          text: "Confirm here: https://attacker.example.invalid/verify?token=bad",
        },
      ]),
    });
    expect(phishRes.updatedRequest.pendingConfirmationUrl).toBeUndefined();
    expect(phishRes.updatedRequest.confirmationLinkStatus).toBe("blocked");

    // 3. The saved result of an opened link: confirmed moves click_link -> received, and an open redirect is blocked
    const { personId, brokerId } = onlyRequest(existing);
    const url = "https://www.spokeo.com/optout/confirm?token=safe123";
    const now = new Date("2026-12-18T15:00:00.000Z");
    const openLink = async (result: ConfirmLinkClickResult, changedMeanwhile: Partial<BrokerEmailRequest> = {}) => {
      const basedOn = pendingRes.updatedRequest;
      const entry = { lastRunAt: existing.sentAt, lastStatus: "submitted" as const, emailRequest: { ...basedOn, ...changedMeanwhile } };
      const people = [{ ...SAMPLE_HOUSEHOLD.people[0]!, id: personId, brokerRunHistory: { [brokerId]: entry } }];
      let vault: Household = { people, relationships: [] };
      const store: PeopleStore = { name: "memory", load: async () => vault, save: async (next) => void (vault = next) };
      const returned = await saveLinkResult(store, { personId, brokerId, basedOn, url, result, now });
      return { returned, saved: vault.people[0]!.brokerRunHistory[brokerId]!.emailRequest! };
    };

    const success = { confirmed: true, statusCode: 200, finalUrl: `${url}&ok=1`, finalDomainTrusted: true, reason: "Confirmed." };
    const confirmed = await openLink(success);
    expect(confirmed.saved).toEqual({
      ...pendingRes.updatedRequest,
      state: "received",
      confirmationLinkStatus: "confirmed",
      confirmationLinkVerifiedAt: now.toISOString(),
    });
    expect(confirmed.returned).toEqual(confirmed.saved);

    const redirected = { confirmed: false, statusCode: 200, finalUrl: "https://evil.example.invalid/phish", finalDomainTrusted: false, reason: "Redirected." };
    expect((await openLink(redirected)).saved).toEqual({ ...pendingRes.updatedRequest, confirmationLinkStatus: "blocked" });
    expect((await openLink({ confirmed: false, reason: "Timed out." })).saved.confirmationLinkStatus).toBe("failed");

    // 4. The request or its link was replaced while the link was open, so the result is not saved
    for (const replacement of [{ pendingConfirmationUrl: "https://www.spokeo.com/optout/confirm?token=newer" }, { ref: "req-newer123" }]) {
      const replaced = await openLink(success, replacement);
      expect(replaced).toEqual({ returned: undefined, saved: { ...pendingRes.updatedRequest, ...replacement } });
    }

    // 5. A reply saved while the link was open is kept
    expect((await openLink(success, { state: "done_claimed" })).saved).toMatchObject({
      state: "done_claimed",
      confirmationLinkStatus: "confirmed",
    });

    // 6. A one-time link fails the second time, and stays confirmed
    const used = { confirmed: false, statusCode: 410, finalUrl: url, finalDomainTrusted: true, reason: "Gone." };
    expect((await openLink(used, confirmed.saved)).saved).toEqual(confirmed.saved);
  });
});
