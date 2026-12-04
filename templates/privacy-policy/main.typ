// Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.
//
// Privacy policy (India)
//
// A privacy policy for a website, app or online store, set out around the
// Digital Personal Data Protection Act, 2023 (the "DPDP Act"). Fill in the
// blocks below: your business, the policy details, your grievance officer,
// and the lists of data, purposes, service providers and retention periods.
// The text after them only reads these values. Everything in [square
// brackets] is a made-up placeholder; replace it, and remove the brackets.
//
// Before you publish:
// - Describe what you really do. Delete rows that do not apply and add the
//   ones that do; a policy that does not match your practice is worse than
//   none.
// - The DPDP Act is brought into force in stages, and the DPDP Rules set
//   details such as notice content, response times and erasure periods.
//   Check which provisions and rules are in force when you publish.
// - This policy is not the consent notice itself. When you ask for consent,
//   the Act expects a notice that goes with the request and says what data
//   you collect and why. The person can ask to read it in English or in any
//   language in the Eighth Schedule to the Constitution.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your business (the Data Fiduciary)

#let business = (
  name: "[Acme Traders Pvt Ltd]",
  address: "[Unit 4, Example Industrial Estate, Andheri East, Mumbai 400093]",
  services: "[the website www.acmetraders.example, our mobile app and our online store]",
  email: "[privacy@acmetraders.example]",   // where people send privacy requests
)

// ---------------------------------------------------------------------------
// Policy details

#let policy = (
  effective-date: "[1 January 2027]",
  updated: "[4 December 2026]",
  city: "[Mumbai]",                         // courts with jurisdiction
  // How people withdraw consent. Make it as easy as giving consent.
  withdraw-how: "[using the unsubscribe link in any marketing email, changing the privacy settings in your account, or writing to us]",
  // Days within which you reply to a request or grievance. The DPDP Rules
  // set a maximum time: confirm it and keep this number within it.
  response-days: 30,
  outside-india: true,                      // true if any data is stored or processed outside India
)

// ---------------------------------------------------------------------------
// Grievance officer (a Significant Data Fiduciary must name a Data
// Protection Officer based in India here instead)

#let grievance-officer = (
  name: "[Kavita Menon]",
  designation: "[Grievance Officer]",
  email: "[grievance@acmetraders.example]",
  phone: "[+91 22 0000 0000]",
  address: business.address,
)

// ---------------------------------------------------------------------------
// What you collect: (category, examples). The bracketed sentences describe
// sample practices: keep them only if they are true for you.

#let data-collected = (
  ("Identity and contact details", "Name, email address, phone number, billing and delivery addresses."),
  ("Account details", "Login details, order history and preferences. [Passwords are stored only in hashed form.]"),
  ("Order and payment details", "Items bought, amounts and payment status. [Card and UPI details are handled by our payment provider; we do not store full card numbers.]"),
  ("Device and usage data", "IP address, browser and device type, pages visited and cookie identifiers, collected when you use our services."),
  ("Communications", "Messages you send us and records of your calls or chats with our support team."),
)

// Why you use it.
#let purposes = (
  "to create and manage your account;",
  "to process orders, payments, deliveries, returns and refunds;",
  "to answer your questions and handle complaints;",
  "to send you messages about your orders and your account;",
  "to send you offers and news, only if you have agreed to receive them;",
  "to keep our services secure, prevent fraud and fix faults;",
  "to understand how our services are used, so we can improve them; and",
  "to meet our legal duties, including tax and accounting records.",
)

// Data Processors and others you share data with: (who, why).
#let processors = (
  ("[Example Cloud Pvt Ltd]", "Hosting and data storage"),
  ("[Example Payments Pvt Ltd]", "Processing payments and refunds"),
  ("[Example Logistics Pvt Ltd]", "Delivering orders"),
  ("[Example Mailer Pvt Ltd]", "Sending emails and text messages"),
  ("[Example Analytics Inc.]", "Measuring how our website is used"),
)

// How you protect personal data. List only the safeguards you actually use.
#let safeguards = (
  "[encryption of data in transit]",
  "[access controls that limit who can see personal data]",
  "[staff training]",
  "[contracts that require our Data Processors to protect the data]",
)

// How long you keep each kind of data: (data, period). Choose periods you
// can justify, and check any period set by law for your kind of business.
#let retention = (
  ("Account details", "While your account is open, and for [1 year] after it is closed."),
  ("Order, invoice and payment records", "For as long as tax and accounting laws require us to keep them."),
  ("Marketing preferences", "Until you withdraw your consent."),
  ("Device and usage data", "[13 months] from collection."),
  ("Support communications", "[2 years] after your query is closed."),
)

// ---------------------------------------------------------------------------
// Layout

#let data-collected = as-list(data-collected, rows: true)
#let purposes = as-list(purposes)
#let processors = as-list(processors, rows: true)
#let safeguards = as-list(safeguards)
#let retention = as-list(retention, rows: true)

#show: doc-setup.with(title: "Privacy policy", footer-note: legal-note)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #heading(level: 1)[Privacy policy]
    #business.name
  ],
  align(bottom, kv-table((
    ("Effective date", policy.effective-date),
    ("Last updated", policy.updated),
  ))),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#clause[Who we are][
  + #business.name, of #business.address (“*we*”, “*us*”, “*our*”), decides why and how personal data is processed when you use #business.services (our “*services*”). Under the Digital Personal Data Protection Act, 2023 (the “*Act*”), we are the *Data Fiduciary* for that data.
  + This policy explains what personal data we collect, why, who we share it with, how long we keep it, and the rights you have. In it, “*you*” means the person the data is about, called the *Data Principal* in the Act. Other terms, such as *personal data* and *Data Processor*, have the meaning the Act gives them.
]

#clause[Personal data we collect][
  + We collect the following personal data:

    #table(
      columns: (auto, 1fr),
      table-head([Kind of data], [Examples]),
      ..data-collected.flatten(),
    )

  + We collect it from you when you use our services or contact us, automatically from your device when you use our website or app, and from partners who act for us, such as our payment provider and delivery partners.
]

#clause[Why we use it][
  // Every purpose listed here needs a lawful basis under the Act: consent,
  // or one of the legitimate uses the Act lists. Ask a lawyer which applies.
  + We use personal data only for purposes we have told you about:
    #for p in purposes [- #p]
  + We use only as much personal data as we need for each purpose.
]

#clause[Consent and how to withdraw it][
  + Where we rely on your consent, we ask for it with a notice that tells you what data we will process and why. We process the data only for the purposes you have agreed to.
  + The Act also allows some processing without consent, for certain legitimate uses. This includes when you give us your data voluntarily for a specific purpose, such as your delivery address for an order, and do not tell us you object to its use for that purpose, and when the law requires us to process it.
  + You may withdraw your consent at any time by #policy.withdraw-how. Withdrawing is as easy as giving consent. It does not affect processing carried out before you withdrew. Some services may not work without the data, and we will tell you if so.
  + When you withdraw consent, we will stop processing the data, and have our Data Processors stop, within a reasonable time, unless the law requires or allows us to keep processing it.
  + You may also give, manage, review or withdraw consent through a Consent Manager registered with the Data Protection Board of India, where we support one.
]

#clause[Who we share it with][
  + We do not sell your personal data.
  + We share personal data with Data Processors who process it for us under contract, only for the purposes in this policy and with safeguards to protect it:

    #table(
      columns: (1fr, 1fr),
      table-head([Who], [What they do for us]),
      ..processors.flatten(),
    )

  + We may also share personal data when the law, a court or a government authority requires it; with our professional advisers, such as lawyers and auditors, who owe us confidentiality; and with a buyer or successor of our business, who will be bound by the same terms as this policy.
]

#clause[Transfers outside India][
  #if policy.outside-india [
    Some of our Data Processors store or process personal data outside India. We transfer personal data outside India only as the Act allows, and not to any country or territory the Central Government has restricted under the Act.
  ] else [
    We store and process your personal data in India.
  ]
]

#clause[How long we keep it][
  + We keep personal data only as long as we need it for the purpose we collected it for, or as long as the law requires:

    #table(
      columns: (auto, 1fr),
      table-head([Data], [How long we keep it]),
      ..retention.flatten(),
    )

  + When we no longer need the data, or you withdraw consent, we erase it and have our Data Processors erase it, unless the law requires us to keep it.
]

#clause[How we protect it][
  // The safeguards come from `safeguards` in the data block: list only the
  // ones you actually use.
  + We take reasonable security safeguards to prevent a personal data breach#if safeguards.len() > 0 [, including #safeguards.join(", ", last: " and ")].
  + If a personal data breach happens, we will inform the Data Protection Board of India and each person affected, as the Act requires.
]

#clause[Your rights][
  + You have the right:
    + to get a summary of the personal data we process about you and of our processing of it, and the identities of the other Data Fiduciaries and Data Processors we have shared it with, with a description of the data shared;
    + to have your personal data corrected, completed or updated;
    + to have your personal data erased when it is no longer needed for the purpose it was collected for, unless the law requires us to keep it;
    + to have your grievances about our processing dealt with by us; and
    + to nominate another person to exercise your rights if you die or become unable to exercise them.
  + To use any of these rights, write to #business.email. We may need to confirm your identity first. We will respond within #plural(policy.response-days, "day").
  + When you use these rights, please give us accurate information and do not make false or frivolous complaints.
]

#clause[Children and persons with disabilities][
  + Our services are not meant for children, that is, anyone under 18. We do not knowingly collect a child’s personal data without first getting verifiable consent from the child’s parent or lawful guardian.
  + We do not track or monitor the behaviour of children, or direct targeted advertising at them.
  + For a person with a disability who has a lawful guardian, we process personal data with the verifiable consent of that guardian.
]

#clause(label: <grievance>)[Grievance officer][
  + If you have a question or complaint about how we handle your personal data, contact our grievance officer:

    #kv-table((
      ("Name", grievance-officer.name),
      ("Designation", grievance-officer.designation),
      ("Email", grievance-officer.email),
      ("Phone", grievance-officer.phone),
      ("Address", grievance-officer.address),
    ))

  + We will respond within #plural(policy.response-days, "day") of receiving your complaint.
]

#clause[Complaints to the Data Protection Board of India][
  If you are not satisfied with our response to your grievance, you may complain to the Data Protection Board of India. Please contact us first under #clause-ref(<grievance>), as the Act expects you to use our grievance process before going to the Board.
]

#clause[Changes to this policy][
  We may change this policy from time to time. We will publish the new version with its effective date and, for significant changes, tell you by email or by a notice in our services. Where a change needs your consent, we will ask for it.
]

#clause[Governing law][
  This policy is governed by the laws of India, and the courts at #policy.city have jurisdiction over any matter arising from it.
]
