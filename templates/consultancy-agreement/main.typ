// Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.
//
// Consultancy agreement (India)
//
// For a business hiring an independent consultant or freelancer. Fill in
// the blocks below: the client, the consultant, the agreement details, and
// the services and fees (printed as Schedule 1). The text after them only
// reads these values. Everything in [square brackets] is a made-up
// placeholder; replace it, and remove the brackets.
//
// Before you sign:
// - Stamp duty. Stamp duty on agreements is set by each state and varies by
//   state. Check what applies where the agreement is signed and pay it (for
//   example on e-stamp paper) before or when you sign. An agreement that is
//   not properly stamped may not be accepted as evidence until the duty and
//   any penalty are paid.
// - Tax. Ask your accountant which TDS provision and rate apply to these
//   payments, and whether the consultant has to charge GST.
// - No non-compete. Do not add a clause stopping the consultant from working
//   for others after the agreement ends: a post-termination non-compete is
//   generally unenforceable under section 27 of the Indian Contract Act, 1872.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// The client (the business buying the services)

#let client = (
  name: "[Acme Traders Pvt Ltd]",
  description: "[a company incorporated in India]",
  address: "[Unit 4, Example Industrial Estate, Andheri East, Mumbai 400093]",
  email: "[legal@acmetraders.example]",   // for notices under the agreement
  signatory: "[Ravi Kumar]",              // the person signing for the client
  designation: "[Director]",
  contact: "[Anita Rao, Head of Operations]",  // who the consultant reports to day to day
)

// ---------------------------------------------------------------------------
// The consultant

#let consultant = (
  name: "[Priya Sharma]",
  description: "[an individual]",         // or "a sole proprietorship", "a company incorporated in India", …
  address: "[Flat 12, Sample Apartments, Koramangala, Bengaluru 560034]",
  email: "[priya@sharmaconsulting.example]",
  pan: "[AAAPA0000A]",
  gstin: none,                            // the GSTIN as a string if registered under GST, else none
  signatory: "[Priya Sharma]",            // the same as `name` for an individual; for a firm or company, the person signing for it
  designation: "[Consultant]",
)

// ---------------------------------------------------------------------------
// Agreement details

#let agreement = (
  date: "[4 December 2026]",       // date of signing, printed as written
  city: "[Mumbai]",                // place of signing; also the seat of arbitration and the courts
  start-date: "[1 January 2027]",
  term-months: 6,                  // length of the engagement
  notice-days: 30,                 // notice either party gives to end it without a reason
  cure-days: 15,                   // time to put right a breach after notice
  payment-days: 15,                // days the client has to pay a correct invoice
  invoicing: "monthly in arrears, at the end of each calendar month",
  // Each party's total liability is capped at the fees paid and payable in
  // this many months before the claim (see the liability clause).
  cap-months: 6,
  negotiation-days: 30,            // days of talks before a dispute can go to arbitration
)

// ---------------------------------------------------------------------------
// Schedule 1: services, deliverables and fees

#let services = (
  "[Review the client’s current warehouse and dispatch processes in Mumbai and Pune.]",
  "[Recommend changes to stock layout, picking and dispatch, with expected costs and savings.]",
  "[Help the client’s team put the agreed changes in place, including staff training.]",
  "[Attend a weekly review call with the client’s contact person.]",
)

// Deliverables and when each is due. Leave the list empty, (), for none.
#let deliverables = (
  ("[Current-state report on both warehouses]", "[31 January 2027]"),
  ("[Recommendations report with a cost and savings estimate]", "[28 February 2027]"),
  ("[Training material and a final implementation report]", "[30 June 2027]"),
)

// Fees in whole rupees, before any GST. `basis` says when or how often each is due.
#let fees = (
  (description: "[Monthly fee for the services]", basis: "[per month]", amount: 120000),
  (description: "[Fee on acceptance of the recommendations report]", basis: "[one time]", amount: 50000),
)

// ---------------------------------------------------------------------------
// Layout

#let services = as-list(services)
#let deliverables = as-list(deliverables, rows: true)
#let fees = as-list(fees)

#show: doc-setup.with(title: "Consultancy agreement", footer-note: legal-note, prose: true)

#title-block[Consultancy agreement]

This consultancy agreement (the “*Agreement*”) is made on #agreement.date at #agreement.city between:

#enum(
  numbering: "(1)",
  [*#client.name*, #client.description, of #client.address (the “*Client*”); and],
  [*#consultant.name*, #consultant.description, of #consultant.address (the “*Consultant*”).],
)

Each is a “*Party*” and together they are the “*Parties*”.

#clause[Services][
  + The Consultant will provide the services and deliverables described in Schedule 1 (the “*Services*”) with reasonable skill, care and diligence, and in line with good industry practice and the Client’s reasonable instructions.
  + The Consultant decides how, when and where to perform the Services, subject to any deadlines in Schedule 1. The Consultant will keep #client.contact (or another person the Client names) informed of progress.
  + Any change to the Services, including their scope, deadlines or fees, must be agreed in writing by both Parties.
  + The Client will give the Consultant the information, access and decisions it reasonably needs to perform the Services, in good time.
]

#clause[Term][
  + This Agreement starts on #agreement.start-date and lasts for #plural(agreement.term-months, "month"), unless it is ended earlier under #clause-ref(<termination>).
  + The Parties may extend this Agreement by agreeing in writing before it ends.
]

#clause[Fees, invoices and tax][
  + The Client will pay the Consultant the fees set out in Schedule 1. The fees cover all the Consultant’s costs of performing the Services except expenses approved under #clause-ref(<expenses>).
  + The Consultant will invoice #agreement.invoicing. Each invoice must show the Services and the period it covers. The Client will pay each correct invoice within #plural(agreement.payment-days, "day") of receiving it, by bank transfer to the account named on the invoice.
  // GST: whether the Consultant must register depends on the kind of supply
  // and the turnover limits in force. Ask an accountant.
  #if consultant.gstin == none [
    + The fees do not include GST. The Consultant is not registered under GST and will not charge it. If the Consultant becomes registered, it will tell the Client in writing and, from then on, add GST at the applicable rate to its invoices and issue tax invoices that meet GST law.
  ] else [
    + The fees do not include GST. The Consultant is registered under GST (GSTIN #consultant.gstin) and will add GST at the applicable rate to its invoices, which will be tax invoices that meet GST law.
  ]
  // TDS: the Act is named without a year so the text stays right whichever
  // Income-tax Act is in force. The section and rate depend on the kind of
  // service and on current rules; do not write them in here. Confirm them
  // with your accountant.
  + The Client will deduct tax at source (TDS) from its payments as required by the Income-tax Act and the rules under it, pay the tax to the government, and give the Consultant TDS certificates as the law requires. Tax deducted and paid in this way counts as paid to the Consultant.
  + If the Client disputes part of an invoice in good faith, it will tell the Consultant in writing with reasons within #plural(agreement.payment-days, "day") of receiving it and pay the undisputed part on time. The Parties will try to settle the disputed part promptly.
]

#clause(label: <expenses>)[Expenses][
  + The Client will reimburse reasonable travel and other out-of-pocket expenses that the Consultant incurs in performing the Services, but only if the Client approved them in writing in advance.
  + Approved expenses are reimbursed at actual cost, without mark-up, against receipts, and are claimed with the next invoice.
]

#clause(label: <ip>)[Intellectual property][
  // The assignment says "throughout the world and for the full term" on
  // purpose: Indian copyright law can read an assignment that leaves out
  // its territory or duration narrowly. Keep those words, and the sentence
  // saying the assignment does not lapse: an assignment that is not used
  // can otherwise lapse. If the consultant
  // will assign only once paid, change "as and when it is created" to
  // "on payment of the fees for it".
  + “*Work Product*” means everything the Consultant creates for the Client under this Agreement, alone or with others, including the deliverables in Schedule 1 and all documents, designs, software, data and reports, and all intellectual property rights in them.
  + The Consultant assigns to the Client all right, title and interest in the Work Product, as and when it is created, throughout the world and for the full term of those rights, including the right to adapt, modify, publish and license it. This assignment does not lapse if the Client does not use any of these rights.
  + To the extent the law allows, the Consultant waives, and agrees not to assert, any moral rights in the Work Product.
  + Anything the Consultant owned or created before or outside this Agreement (“*Background Material*”) stays the Consultant’s property. Where Background Material forms part of the Work Product, the Consultant grants the Client a non-exclusive, perpetual, royalty-free, worldwide licence to use, copy and modify it as part of the Work Product.
  + The Consultant confirms that the Work Product will be its own original work and that, as far as it knows, using it as this Agreement allows will not infringe anyone else’s rights.
  + The Consultant will sign any document and do anything else reasonably needed to record or protect the Client’s rights in the Work Product, at the Client’s cost.
]

#clause(label: <confidentiality>)[Confidentiality and personal data][
  + “*Confidential Information*” means all information about the Client’s business, customers, staff, finances and plans that the Consultant receives or learns under this Agreement, and the Work Product. It does not include information that is or becomes public other than through a breach of this Agreement, that the Consultant lawfully knew before the Client shared it, or that the Consultant lawfully receives from a third party who is free to share it.
  + The Consultant will keep Confidential Information confidential, use it only to perform the Services, and disclose it only to people who need it for the Services and are bound by duties of confidence at least as strict as this clause, or as required by law.
  + When this Agreement ends, or earlier if the Client asks, the Consultant will return or destroy all Confidential Information and Client property in its possession or control, and confirm in writing that it has done so.
  + If the Consultant processes personal data for the Client, it will do so only on the Client’s documented instructions, keep it secure, tell the Client without delay about any breach affecting it, and help the Client meet its duties under the Digital Personal Data Protection Act, 2023.
  + This clause continues after this Agreement ends.
]

#clause[Independent contractor][
  // Calling someone a consultant does not settle the question. If the
  // client sets fixed hours, supervises the work day to day and the person
  // works only for the client, a court or authority may treat them as an
  // employee, with provident fund, gratuity and other employer duties.
  + The Consultant is an independent contractor. Nothing in this Agreement makes the Consultant an employee, partner or agent of the Client.
  + The Consultant is responsible for its own taxes, registrations and statutory contributions, and is not entitled to salary, provident fund, gratuity, leave or any other employee benefit from the Client.
  + The Consultant has no authority to make commitments for the Client or bind it in any way.
  + The Consultant may work for others while this Agreement lasts, as long as it does not breach #clause-ref(<confidentiality>) and it tells the Client promptly of any conflict of interest.
  + The Consultant may not subcontract any part of the Services without the Client’s prior written consent, and remains responsible for the work of any subcontractor.
]

#clause(label: <termination>)[Termination][
  + Either Party may end this Agreement for any reason by written notice to the other, which takes effect #plural(agreement.notice-days, "day") after it is given.
  + Either Party may end this Agreement at once by written notice if the other Party commits a material breach of it and, where the breach can be put right, fails to put it right within #plural(agreement.cure-days, "day") after receiving written notice asking it to.
  + When this Agreement ends, the Client will pay for Services properly performed up to the date it ends (with any periodic fee in proportion) and for approved expenses incurred before that date. The Consultant will deliver all Work Product, finished or not, and return the Client’s property and Confidential Information.
  + These continue after this Agreement ends: #clause-ref(<ip>), #clause-ref(<confidentiality>), #clause-ref(<liability>), #clause-ref(<disputes>), #clause-ref(<law>), and any other term that by its nature should continue.
]

#clause(label: <liability>)[Limits on liability][
  // A cap on liability is a commercial term: agree the period (or a fixed
  // rupee figure) with the other side. Courts read caps strictly, so keep
  // the wording clear.
  + Neither Party is liable to the other for any indirect or consequential loss, or for any loss of profit, revenue or goodwill, arising out of or in connection with this Agreement.
  + Each Party’s total liability arising out of or in connection with this Agreement is limited to the fees paid and payable under it in the #plural(agreement.cap-months, "month") before the event giving rise to the claim.
  + These limits do not apply to a breach of #clause-ref(<confidentiality>), to infringement of intellectual property rights, to fraud, gross negligence or wilful misconduct, to the Client’s duty to pay fees and approved expenses, or to any liability that cannot be limited by law.
]

#clause(label: <disputes>)[Dispute resolution][
  // Arbitration keeps disputes private, but it has costs. Choose a seat both
  // parties can reach. If you would rather go to court, delete this clause
  // and the words "Subject to clause …" in the governing law clause.
  + The Parties will first try to settle any dispute arising out of or in connection with this Agreement by discussion in good faith.
  + If the dispute is not settled within #plural(agreement.negotiation-days, "day") after one Party notifies the other of it in writing, either Party may refer it to arbitration by a sole arbitrator appointed by agreement between the Parties or, if they cannot agree, appointed in accordance with the Arbitration and Conciliation Act, 1996. The arbitration will be conducted under that Act.
  + The seat and venue of the arbitration is #agreement.city. The arbitration will be conducted in English. The award is final and binding on the Parties.
  + Nothing in this clause prevents a Party from seeking interim or injunctive relief from a competent court.
]

#clause(label: <law>)[Governing law and jurisdiction][
  + This Agreement is governed by the laws of India, including the Indian Contract Act, 1872.
  + Subject to #clause-ref(<disputes>), the courts at #agreement.city have exclusive jurisdiction over any matter arising out of or in connection with this Agreement.
]

// The General clause's sub-clauses. The last one is printed in one piece
// with the signatures, so the signatures never sit alone on a page. Add or
// remove entries as you need; the numbering follows.
#let general = (
  [This Agreement, with Schedule 1, is the entire agreement between the Parties about its subject and replaces any earlier agreement, proposal or understanding about it.],
  [Any change to this Agreement must be in writing and signed by both Parties.],
  [Neither Party may assign or transfer this Agreement without the other Party’s prior written consent.],
  [Notices under this Agreement must be in writing and delivered by hand, by post to the address given above, or by email to: the Client at #(client.email + ";") the Consultant at #consultant.email. A Party may change its address or email by notice to the other.],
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

    #sign-block(
      (org: client.name, name: client.signatory, role: client.designation, date: true),
      // An individual signs for themselves, so there is no "For …" line.
      (org: if consultant.signatory == consultant.name { none } else { consultant.name }, name: consultant.signatory, role: consultant.designation, date: true),
    )
  ]
]

#pagebreak()

= Schedule 1: services, deliverables and fees

== Services

#for s in services [- #s]

#if deliverables.len() > 0 [
  == Deliverables

  #table(
    columns: (1fr, auto),
    table-head([Deliverable], [Due by]),
    ..deliverables.flatten(),
  )
]

== Fees

#table(
  columns: (1fr, auto, auto),
  align: (left, left, right),
  table-head([Fee], [When due], if consultant.gstin == none [Amount] else [Amount before GST]),
  ..fees.map(f => (f.description, f.basis, inr(f.amount, decimals: 0))).flatten(),
)

Invoiced #agreement.invoicing, and payable within #plural(agreement.payment-days, "day") of a correct invoice. GST is extra where applicable; TDS is deducted as required by law.

== Details

#kv-table((
  ("Client’s contact person", client.contact),
  ("Consultant’s PAN", consultant.pan),
  ("Consultant’s GSTIN", if consultant.gstin == none { "Not registered" } else { consultant.gstin }),
))
