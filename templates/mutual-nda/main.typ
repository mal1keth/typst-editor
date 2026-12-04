// Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.
//
// Mutual non-disclosure agreement (India)
//
// A two-way NDA: each party may share confidential information with the
// other while they discuss a possible deal. Fill in the blocks below: the two
// parties and the agreement details. The text after them only reads these
// values. Everything in [square brackets] is a made-up placeholder; replace
// it, and remove the brackets.
//
// Before you sign:
// - Stamp duty. Stamp duty on agreements is set by each state and varies by
//   state. Check what applies where the agreement is signed and pay it (for
//   example on e-stamp paper) before or when you sign. An agreement that is
//   not properly stamped may not be accepted as evidence until the duty and
//   any penalty are paid.
// - No non-compete. Do not add a clause stopping either party from doing
//   business after the agreement ends: a post-termination non-compete is
//   generally unenforceable under section 27 of the Indian Contract Act, 1872.
// - Signatures. Electronic signatures recognised under the Information
//   Technology Act, 2000 (such as Aadhaar eSign or a digital signature
//   certificate) are easier to prove than a scanned signature.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// The parties

#let party-a = (
  name: "[Acme Traders Pvt Ltd]",
  description: "[a company incorporated in India]",  // or "an individual", "a partnership firm", …
  address: "[Unit 4, Example Industrial Estate, Andheri East, Mumbai 400093]",
  email: "[legal@acmetraders.example]",              // for notices under the agreement
  signatory: "[Ravi Kumar]",                         // the person signing for this party; the same as `name` for an individual
  designation: "[Director]",
)

#let party-b = (
  name: "[Globex Interiors Pvt Ltd]",
  description: "[a company incorporated in India]",
  address: "[2nd Floor, Sample Business Park, Baner, Pune 411045]",
  email: "[contracts@globexinteriors.example]",
  signatory: "[Meera Iyer]",
  designation: "[Chief Executive Officer]",
)

// ---------------------------------------------------------------------------
// Agreement details

#let agreement = (
  date: "[4 December 2026]",   // date of signing, printed as written
  city: "[Mumbai]",            // place of signing; also the seat of arbitration and the courts
  // Why the parties are sharing information. Completes the sentence
  // "for the purpose of …".
  purpose: "[evaluating a possible partnership for the supply of office furniture]",
  term-years: 2,        // how long the agreement lasts (information can be shared during this time)
  notice-days: 30,      // notice either party gives to end it early
  survival-years: 3,    // how long the duty of confidence lasts after the agreement ends
  return-days: 15,      // days to return or destroy information after a request
  negotiation-days: 30, // days of talks before a dispute can go to arbitration
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Mutual non-disclosure agreement", footer-note: legal-note, prose: true)

#title-block[Mutual non-disclosure agreement]

This mutual non-disclosure agreement (the “*Agreement*”) is made on #agreement.date at #agreement.city between:

#enum(
  numbering: "(1)",
  [*#party-a.name*, #party-a.description, of #(party-a.address + ";") and],
  [*#party-b.name*, #party-b.description, of #party-b.address.],
)

Each is a “*Party*” and together they are the “*Parties*”.

#clause[Purpose][
  + The Parties wish to share information with each other for the purpose of #agreement.purpose (the “*Purpose*”).
  + A Party that shares information under this Agreement is the “*Disclosing Party*” and a Party that receives it is the “*Receiving Party*”. Each Party may be both.
]

#clause[Confidential information][
  + “*Confidential Information*” means all information that the Disclosing Party, or anyone acting for it, shares with the Receiving Party in connection with the Purpose, before or after the date of this Agreement, in writing, orally, electronically, by inspection or in any other form, that is marked or described as confidential or that a reasonable person would understand to be confidential. It includes business plans, customer and supplier details, prices, financial information, product designs, software, technical data, know-how and personal data. The fact that the Parties are in discussions, and what they discuss, is also Confidential Information.
  + Confidential Information does not include information that the Receiving Party can show, by written records:
    + is or becomes public other than through a breach of this Agreement;
    + was lawfully known to it, free of any duty of confidence, before the Disclosing Party shared it;
    + it lawfully receives from a third party who is free to share it; or
    + it develops independently, without using the Confidential Information.
]

#clause[Obligations of the Receiving Party][
  // Do not add a non-compete here: restraints on carrying on a business
  // after the agreement ends are generally unenforceable under section 27 of
  // the Indian Contract Act, 1872. A non-solicitation clause also needs a
  // lawyer's advice.
  + The Receiving Party will use Confidential Information only for the Purpose and will not disclose it to anyone except as this Agreement allows.
  + The Receiving Party will protect Confidential Information with at least the care it uses for its own confidential information of a similar kind, and in any case with reasonable care.
  + The Receiving Party may disclose Confidential Information to its directors, employees, professional advisers and consultants who need to know it for the Purpose (its “*Representatives*”), as long as they are bound by duties of confidence at least as strict as this Agreement. The Receiving Party is responsible for any act or omission of its Representatives that would breach this Agreement if done by the Receiving Party.
  + The Receiving Party will not copy Confidential Information except as reasonably needed for the Purpose, and will not reverse engineer or decompile any sample, prototype or software that the Disclosing Party supplies.
  + The Receiving Party will tell the Disclosing Party promptly in writing if it becomes aware of any unauthorised use or disclosure of Confidential Information, and will help the Disclosing Party limit the harm.
  + Where Confidential Information includes personal data, the Receiving Party will process it only for the Purpose and in line with applicable law, including the Digital Personal Data Protection Act, 2023.
]

#clause[Disclosure required by law][
  + The Receiving Party may disclose Confidential Information to the extent it is required to by law, by a regulator, or by an order of a court, tribunal or government authority.
  + Where the law allows, the Receiving Party will first give the Disclosing Party prompt written notice, so that the Disclosing Party can seek a protective order or other remedy, and will disclose only the part it is legally required to disclose.
]

#clause[Term and survival][
  // Pick a survival period that matches how long the information stays
  // valuable to its owner.
  + This Agreement starts on the date above and lasts for #plural(agreement.term-years, "year"), unless either Party ends it earlier by written notice to the other, which takes effect #plural(agreement.notice-days, "day") after it is given.
  + The Receiving Party’s obligations under this Agreement continue for #plural(agreement.survival-years, "year") after this Agreement ends. For any trade secret, they continue for as long as the information remains a trade secret.
  + Ending this Agreement does not affect any right or obligation that arose before it ended.
]

#clause[Return or destruction][
  + Within #plural(agreement.return-days, "day") after the Disclosing Party asks in writing, or after this Agreement ends, the Receiving Party will return or destroy, as the Disclosing Party directs, all Confidential Information in its possession or control, including copies and notes, and will confirm in writing that it has done so.
  + The Receiving Party may keep copies that it must keep by law, and copies held in automatic electronic back-ups that are not readily accessible, as long as it keeps them confidential under this Agreement for as long as it holds them.
]

#clause[No licence, no warranty, no commitment][
  + Confidential Information remains the property of the Disclosing Party. This Agreement does not grant any licence or other right in any patent, copyright, trade mark or other intellectual property, except the limited right to use Confidential Information for the Purpose.
  + Confidential Information is provided “as is”. The Disclosing Party does not promise that it is accurate or complete, but this does not limit any promise made in a later written agreement between the Parties.
  + This Agreement does not oblige either Party to share any particular information or to enter into any further transaction. Either Party may end the discussions at any time.
]

#clause[Remedies][
  + Each Party accepts that a breach of this Agreement may cause the Disclosing Party harm for which damages alone may not be an adequate remedy.
  + In addition to any other remedy, the Disclosing Party may seek an injunction, specific performance or other equitable relief from a competent court to prevent or stop a breach or threatened breach of this Agreement.
]

#clause(label: <disputes>)[Dispute resolution][
  // Arbitration keeps disputes private, but it has costs. Choose a seat both
  // parties can reach. If you would rather go to court, delete this clause
  // and the words "Subject to clause …" in the governing law clause.
  + The Parties will first try to settle any dispute arising out of or in connection with this Agreement by discussion between their senior representatives.
  + If the dispute is not settled within #plural(agreement.negotiation-days, "day") after one Party notifies the other of it in writing, either Party may refer it to arbitration by a sole arbitrator appointed by agreement between the Parties or, if they cannot agree, appointed in accordance with the Arbitration and Conciliation Act, 1996. The arbitration will be conducted under that Act.
  + The seat and venue of the arbitration is #agreement.city. The arbitration will be conducted in English. The award is final and binding on the Parties.
  + Nothing in this clause prevents a Party from seeking interim or injunctive relief from a competent court.
]

#clause[Governing law and jurisdiction][
  + This Agreement is governed by the laws of India, including the Indian Contract Act, 1872.
  + Subject to #clause-ref(<disputes>), the courts at #agreement.city have exclusive jurisdiction over any matter arising out of or in connection with this Agreement.
]

// The General clause's sub-clauses. The last one is printed in one piece
// with the signatures, so the signatures never sit alone on a page. Add or
// remove entries as you need; the numbering follows.
#let general = (
  [This Agreement is the entire agreement between the Parties about its subject and replaces any earlier agreement or understanding about it.],
  [Any change to this Agreement must be in writing and signed by both Parties.],
  [Neither Party may assign or transfer this Agreement without the other Party’s prior written consent.],
  [Notices under this Agreement must be in writing and delivered by hand, by post to the address given above, or by email to: #party-a.name at #(party-a.email + ";") #party-b.name at #party-b.email. A Party may change its address or email by notice to the other.],
  [If any part of this Agreement is held invalid or unenforceable, the rest of it continues in force.],
  [A failure or delay in exercising a right under this Agreement is not a waiver of that right.],
  [This Agreement may be signed in counterparts, including by electronic signature. Each counterpart is an original, and together they form one agreement.],
)

#let general = as-list(general)

#clause[General][
  // In a block, so the gap to the last sub-clause is the 0.75 em between
  // sub-clauses, not the space after a list.
  #if general.len() > 1 { block(below: 0.75em, enum(..general.slice(0, -1))) }
  #block(breakable: false, above: 0.75em)[
    #if general.len() > 0 [
      #enum(start: general.len(), general.last())

      #v(1.5em)
    ]

    Signed by the Parties, or their authorised representatives, on the dates below.

    #v(0.6em)

    // An individual signs for themselves, so there is no "For …" line.
    #sign-block(
      (org: if party-a.signatory == party-a.name { none } else { party-a.name }, name: party-a.signatory, role: party-a.designation, date: true),
      (org: if party-b.signatory == party-b.name { none } else { party-b.name }, name: party-b.signatory, role: party-b.designation, date: true),
    )
  ]
]
