/** The demo's mail. Everything is fictional: example.com, example.org and example.net only. */
export interface DemoMail {
  from: string;
  subject: string;
  text: string;
  hoursAgo: number;
  /** Default: the mailbox itself. */
  to?: string;
  id?: string;
  /** Ids of the earlier messages in the conversation, oldest first. */
  after?: string[];
  seen?: boolean;
  list?: boolean;
  /** Default: INBOX. */
  folder?: string;
}

export const demoBoxes: Record<string, { name: string; label: string; mail: DemoMail[] }> = {
  "dana@example.com": {
    name: "Dana Lee",
    label: "Work",
    mail: [
      {
        from: "Priya Shah <priya@example.com>",
        subject: "Q3 launch plan",
        hoursAgo: 26,
        id: "launch-1",
        seen: true,
        text: "Hi Dana,\n\nHere's the first pass at the Q3 launch plan. The big open question is whether we ship the onboarding redesign in the same release or hold it for September.\n\nCan you take a look before Thursday's review?\n\nPriya",
      },
      {
        from: "Dana Lee <dana@example.com>",
        to: "Priya Shah <priya@example.com>",
        subject: "Re: Q3 launch plan",
        hoursAgo: 20,
        id: "launch-2",
        after: ["launch-1"],
        seen: true,
        folder: "Sent",
        text: "Thanks Priya, this looks solid. I'd hold the onboarding redesign for September so support has time to update the help center.\n\nOne ask: can we add a rollback plan for the pricing page?\n\nDana",
      },
      {
        from: "Priya Shah <priya@example.com>",
        subject: "Re: Q3 launch plan",
        hoursAgo: 1,
        id: "launch-3",
        after: ["launch-1", "launch-2"],
        text: "Agreed on September. I've added a rollback section (page 4) and moved the pricing page behind a feature flag, so we can switch back in minutes.\n\nI'll send the updated deck to the team this afternoon.\n\nPriya",
      },
      {
        from: "Jordan Kim <jordan@example.com>",
        subject: "Lunch Thursday?",
        hoursAgo: 3,
        text: "Want to grab lunch after the review on Thursday? The new place on 5th has a patio.",
      },
      {
        from: "Sam Seller <sam@example.net>",
        subject: "Quick question about your website",
        hoursAgo: 7,
        text: "Hi Dana, I noticed your site isn't on page one for your main keywords. We can fix that in 30 days, guaranteed.",
      },
      {
        from: "Dana Lee <dana@example.com>",
        to: "Jordan Kim <jordan@example.com>",
        subject: "Notes for the Thursday review",
        hoursAgo: 2,
        seen: true,
        folder: "Drafts",
        text: "Hi Jordan,\n\nThree things to cover on Thursday: the launch date, the rollback plan and who writes the help pages.\n\nDana",
      },
    ],
  },
  "billing@example.org": {
    name: "Billing",
    label: "Billing",
    mail: [
      {
        from: "Marco Rossi <marco@example.org>",
        subject: "Invoice #1042 for October",
        hoursAgo: 2,
        text: "Hi,\n\nInvoice #1042 covers October's design work. Payment terms are net 30.\n\nThanks!\nMarco",
      },
      {
        from: "Ledger Payments <receipts@example.org>",
        subject: "Payment received: $1,250.00",
        hoursAgo: 9,
        seen: true,
        text: "You received a payment of $1,250.00 from Northwind Studio.",
      },
      {
        from: "Avery Chen <avery@example.org>",
        subject: "Contract draft for review",
        hoursAgo: 30,
        seen: true,
        text: "Here's the updated contract with the changes we discussed. Let me know if section 3 works for you.",
      },
    ],
  },
  "dana.lee@example.net": {
    name: "Dana Lee",
    label: "Personal",
    mail: [
      {
        from: "The Weekly Byte <news@example.net>",
        subject: "Issue #87: Building with MCP",
        hoursAgo: 4,
        list: true,
        text: "This week: giving AI agents safe access to your tools, a look at MCP servers, and five reader projects.",
      },
      {
        from: "Rina Park <rina@example.net>",
        subject: "Photos from the weekend",
        hoursAgo: 12,
        text: "The hike was great, thanks for planning it! I'll put the photos in the shared album tonight.\n\nRina",
      },
      {
        from: "Acme Analytics <reports@example.net>",
        subject: "Your weekly traffic report",
        hoursAgo: 28,
        list: true,
        seen: true,
        text: "Visits are up 12% this week. Top page: /pricing.",
      },
    ],
  },
};
