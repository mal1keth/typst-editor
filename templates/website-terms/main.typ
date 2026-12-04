// Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.
//
// Website terms of use (India)
//
// Terms of use for a website or web app run by an Indian business. Fill in
// the blocks below: your business, the terms details and your grievance
// officer. The text after them only reads these values. Everything in
// [square brackets] is a made-up placeholder; replace it, and remove the
// brackets.
//
// Before you publish:
// - Publish these terms with your privacy policy and link to both from
//   every page, for example in the footer.
// - If people can post, upload or share content on your website, it may be
//   an "intermediary" under the Information Technology Act, 2000, and the
//   rules made under it set further duties: what the terms must forbid, how
//   fast to answer complaints, and acting on court orders and government
//   notices. Ask a lawyer which apply to you.
// - If you sell goods or services online, consumer protection and
//   e-commerce rules add more (for example on refunds, cancellations and
//   seller details). These terms do not cover them.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your business

#let business = (
  name: "[Acme Traders Pvt Ltd]",
  address: "[Unit 4, Example Industrial Estate, Andheri East, Mumbai 400093]",
  website: "[www.acmetraders.example]",
  email: "[support@acmetraders.example]",
  phone: "[+91 22 0000 0000]",
)

// ---------------------------------------------------------------------------
// Terms details

#let terms = (
  effective-date: "[1 January 2027]",
  updated: "[4 December 2026]",
  city: "[Mumbai]",                              // courts with jurisdiction
  privacy-policy: "[www.acmetraders.example/privacy]",
  close-account: "[from the settings page of your account, or by writing to us]",
  // Total liability cap: the greater of what the user paid you in this many
  // months before the claim, and this rupee figure.
  cap-months: 12,
  cap-amount: 5000,
)

// ---------------------------------------------------------------------------
// Grievance officer

#let grievance-officer = (
  name: "[Kavita Menon]",
  designation: "[Grievance Officer]",
  email: "[grievance@acmetraders.example]",
  phone: "[+91 22 0000 0000]",
  address: business.address,
)

// How fast you acknowledge and resolve complaints. 24 hours and 15 days are
// the times the IT intermediary rules have set for many complaints; confirm
// the current times, and whether they apply to your website, before you
// publish.
#let grievance-acknowledge-hours = 24
#let grievance-resolve-days = 15

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Terms of use", footer-note: legal-note)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #heading(level: 1)[Terms of use]
    #business.name
  ],
  align(bottom, kv-table((
    ("Effective date", terms.effective-date),
    ("Last updated", terms.updated),
  ))),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#clause[Acceptance of these terms][
  + These terms of use (the “*Terms*”) apply to your use of #business.website and any related pages, apps and services (the “*Website*”), run by #business.name, of #business.address (“*we*”, “*us*”, “*our*”).
  + By using the Website, you agree to these Terms and to our privacy policy at #terms.privacy-policy, which explains how we handle your personal data. If you do not agree, please do not use the Website.
]

#clause[Who may use the Website][
  + You may use the Website only if you are 18 or older and can form a binding contract under Indian law. If you are under 18, you may use it only if a parent or lawful guardian agrees to these Terms for you and supervises your use.
  + If you use the Website for a business, you confirm that you are authorised to accept these Terms for that business, and “you” includes the business.
]

#clause[Your account][
  + Some parts of the Website need an account. You must give accurate, current information when you register and keep it up to date.
  + You are responsible for keeping your login details secret and for everything done through your account. Tell us at once at #business.email if you think someone has used your account without permission.
]

#clause(label: <use>)[Acceptable use][
  // If your website hosts content from users, the IT intermediary rules
  // list kinds of content the terms must forbid. Compare this list with the
  // current rules and add any that are missing.
  + You must not use the Website to:
    + break any law, or help anyone else to do so;
    + host, upload, publish or share content that is unlawful, defamatory, obscene, pornographic, invasive of another person’s privacy, hateful, harmful to children, or that infringes anyone’s intellectual property;
    + impersonate any person, or deliberately mislead anyone about who you are or where content comes from;
    + share content that is false or misleading and meant to cause harm, or that threatens the unity, integrity, defence, security or sovereignty of India, its friendly relations with other countries, or public order;
    + upload viruses or any other malicious code;
    + try to get unauthorised access to the Website, its systems or other users’ accounts, or interfere with how the Website works or with its security;
    + copy, scrape or collect content or data from the Website by automated means without our written permission; or
    + send spam or other unsolicited messages.
]

#clause[Our intellectual property][
  + The Website and everything on it, including its text, images, designs, logos, software and the way it is arranged, belong to us or to those who have licensed them to us, and are protected by law.
  + We give you a limited, personal, non-exclusive, non-transferable licence, which we may withdraw at any time, to view and use the Website for its intended purpose. You may not copy, modify, distribute, sell or make commercial use of any part of it without our written permission.
  + Our names and logos are our trade marks. You may not use them without our written permission.
]

#clause[Content you post][
  + If the Website lets you post, upload or share content, you keep ownership of it. You give us a non-exclusive, royalty-free, worldwide licence to host, store, copy, display and share that content as needed to run and improve the Website, for as long as it is on the Website and for a reasonable time afterwards in our back-ups.
  + You confirm that you have the right to post the content and that it does not break these Terms or the law. You are responsible for it.
  + We may remove or disable access to any content that breaks these Terms or the law, or when a court order or government notice requires us to.
]

#clause[Links to other websites][
  The Website may link to websites and services run by others. We do not control them and are not responsible for their content, products or practices. Your use of them is under their own terms.
]

#clause[Disclaimers][
  + We provide the Website “as is” and “as available”. We try to keep it accurate and running, but we do not promise that it will be uninterrupted, error-free or free of harmful code, or that its content is complete or up to date.
  + Information on the Website is general information, not professional advice. Do not rely on it without checking it for your own situation.
  + To the extent the law allows, we exclude all warranties and conditions that are not set out in these Terms. Nothing in these Terms limits any right you have as a consumer that cannot be limited by law.
]

#clause(label: <liability>)[Limits on our liability][
  // A cap on liability is a business decision; choose figures you can
  // justify. Courts may not enforce a cap that is unreasonable against a
  // consumer.
  + We are not liable for any indirect or consequential loss, or for any loss of profit, revenue, data or goodwill, arising out of or in connection with your use of the Website.
  + Our total liability to you arising out of or in connection with the Website or these Terms is limited to the greater of the amount you paid us in the #plural(terms.cap-months, "month") before the event giving rise to the claim, and #inr(terms.cap-amount, decimals: 0).
  + These limits do not apply to liability for fraud, or to any liability that cannot be limited or excluded by law.
]

#clause(label: <indemnity>)[Indemnity][
  You will indemnify us, and our directors, employees and agents, against any claim, loss, liability or reasonable cost (including reasonable legal fees) arising from a third party’s claim about your breach of these Terms, content you post, or your breach of any law or anyone’s rights in using the Website.
]

#clause[Suspension and termination][
  + We may suspend or end your access to the Website or your account, or remove your content, if you break these Terms or if the law requires us to. Where it is reasonable to do so, we will tell you first and give our reasons.
  + You may stop using the Website at any time, and may close your account #terms.close-account.
  + Clauses that by their nature should continue, including #clause-ref(<liability>) and #clause-ref(<indemnity>), continue after your access ends.
]

#clause[Changes to the Website and these Terms][
  + We may change or stop any part of the Website at any time.
  + We may change these Terms. We will publish the new version on the Website with its effective date and, for significant changes, tell you by email or by a notice on the Website. If you keep using the Website after a change takes effect, you accept the changed Terms.
]

#clause(label: <grievance>)[Grievance officer][
  + In line with the Information Technology Act, 2000 and the rules made under it, we have appointed a grievance officer. You may contact the grievance officer about any content on the Website, any breach of #clause-ref(<use>), or how we have applied these Terms:

    #kv-table((
      ("Name", grievance-officer.name),
      ("Designation", grievance-officer.designation),
      ("Email", grievance-officer.email),
      ("Phone", grievance-officer.phone),
      ("Address", grievance-officer.address),
    ))

  + We will acknowledge your complaint within #plural(grievance-acknowledge-hours, "hour") and aim to resolve it within #plural(grievance-resolve-days, "day") of receiving it.
]

#clause[Governing law and jurisdiction][
  + These Terms are governed by the laws of India. The courts at #terms.city have exclusive jurisdiction over any dispute arising out of or in connection with them or the Website. This does not affect any right you have under consumer protection law to bring a complaint before a consumer commission.
  + If any part of these Terms is held invalid or unenforceable, the rest of them continue in force. If we do not enforce a right under these Terms straight away, we have not given it up.
]

#clause[Contact us][
  For any question about these Terms, contact us:

  #kv-table((
    ("Business", business.name),
    ("Address", business.address),
    ("Email", business.email),
    ("Phone", business.phone),
  ))
]
