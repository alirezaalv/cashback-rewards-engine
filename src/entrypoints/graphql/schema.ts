// The GraphQL schema: every query and mutation the API offers.
export const typeDefs = /* GraphQL */ `
  "UTC date-time, YYYY-MM-DDTHH:MM:SSZ (graphql-date-scalars)."
  scalar DateTime

  enum Policy {
    PURCHASE_TIME
    POSTING_TIME
  }

  "Card-processor events. Internal events (enrolment, switches, reviews, corrections) have their own mutations."
  enum ProcessorEventType {
    AUTHORIZATION
    AUTH_INCREMENT
    AUTH_REVERSAL
    CLEARING
    REFUND
    CHARGEBACK
    REPRESENTMENT
  }

  enum ReviewDecision {
    APPLY
    DISMISS
    LINK
  }

  type Money {
    cents: Int!
    formatted: String!
  }

  input PaymentEventInput {
    type: ProcessorEventType!
    source: String!
    sourceEventId: ID!
    accountId: ID!
    authId: ID
    clearingId: ID
    refundId: ID
    chargebackId: ID
    representmentId: ID
    orderRef: ID
    amountCents: Int
    billingAmountCents: Int
    mcc: String
    authorizedAt: DateTime
    at: DateTime
    postedAt: DateTime
    transactionDate: String
    transactionLocalDateTime: String
    merchant: String
    deliveredAt: DateTime
  }

  type Outcome {
    status: String!
    reason: String
    reviewIds: [ID!]
    released: [ID!]
  }

  type JournalLine {
    ledgerAccount: String!
    debitCents: Int!
    creditCents: Int!
  }

  type JournalEntry {
    entryId: ID!
    seq: Int!
    eventKey: ID!
    kind: String!
    amount: Money!
    purchaseKey: ID
    policy: Policy!
    effectiveAt: DateTime!
    explanation: String!
    planVersionId: ID
    lines: [JournalLine!]!
  }

  type IngestResult {
    eventKey: ID
    delivery: String!
    detail: String
    outcome: Outcome
    seq: Int
    entries: [JournalEntry!]!
  }

  type PurchaseFacts {
    purchaseAt: DateTime!
    purchaseTimeSource: String!
    postedAt: DateTime!
    posted: Money!
    category: String!
    planCode: String!
    planVersionId: ID!
    capMonth: String!
    authEstimate: Money
  }

  type ExplanationEntry {
    entryId: ID!
    kind: String!
    amount: Money!
    eventKey: ID!
    effectiveAt: DateTime!
    explanation: String!
  }

  type DeliveryInfo {
    eventKey: ID
    result: String!
    deliveredAt: DateTime!
    detail: String
  }

  type PurchaseExplanation {
    accountId: ID!
    purchaseKey: ID!
    net: Money!
    summary: String!
    purchase: PurchaseFacts
    entries: [ExplanationEntry!]!
    deliveries: [DeliveryInfo!]!
  }

  type TimelineEvent {
    seq: Int!
    eventKey: ID!
    type: String!
    receivedAt: DateTime!
    outcome: Outcome!
    payload: String!
  }

  type Review {
    reviewId: ID!
    type: String!
    eventKey: ID!
    status: String!
    detail: String!
  }

  type PlanAssignment {
    planCode: String!
    effectiveAt: DateTime!
    kind: String!
  }

  type Account {
    accountId: ID!
    balance: Money!
    currentPlanCode: String
    assignments: [PlanAssignment!]!
    reviews: [Review!]!
    pendingEventKeys: [ID!]!
    journal: [JournalEntry!]!
  }

  input ExpectedPurchaseInput {
    purchaseKey: ID!
    expectedCents: Int!
  }

  type ReconciliationRow {
    purchaseKey: ID!
    expectedCents: Int
    recordedCents: Int!
    differenceCents: Int!
    status: String!
    entryIds: [ID!]!
  }

  type ReconciliationChecks {
    journalBalanced: Boolean!
    stateMatchesJournal: Boolean!
    clearingsWithoutEarn: [ID!]!
    refundsWithoutEffect: [ID!]!
    pendingEventKeys: [ID!]!
    openReviews: [Review!]!
    payloadConflicts: [DeliveryInfo!]!
    invalidDeliveries: [DeliveryInfo!]!
  }

  type Reconciliation {
    accountId: ID!
    recorded: Money!
    expectationSource: String!
    rows: [ReconciliationRow!]!
    mismatchCount: Int!
    checks: ReconciliationChecks!
  }

  type PolicyPurchase {
    purchaseKey: ID!
    actualCents: Int!
    simulatedCents: Int!
    differenceCents: Int!
    actualPlanCode: String
    simulatedPlanCode: String
  }

  type PolicyComparison {
    accountId: ID!
    policy: Policy!
    actual: Money!
    simulated: Money!
    difference: Money!
    persisted: Boolean!
    purchases: [PolicyPurchase!]!
  }

  type ReplayCheck {
    accountId: ID!
    identical: Boolean!
    differences: [String!]!
    entryCount: Int!
  }

  input PlanRuleInput {
    categories: [String!]!
    rateBps: Int!
    monthlyCapCents: Int
    overCapRateBps: Int
  }

  input PlanVersionInput {
    id: ID!
    planCode: String!
    version: Int!
    name: String!
    effectiveFrom: DateTime!
    rules: [PlanRuleInput!]!
  }

  type PlanRule {
    categories: [String!]!
    rateBps: Int!
    monthlyCapCents: Int
    overCapRateBps: Int!
  }

  type PlanVersion {
    id: ID!
    planCode: String!
    version: Int!
    name: String!
    effectiveFrom: DateTime!
    rules: [PlanRule!]!
  }

  type Query {
    "Why did this customer earn this amount on this purchase? Read from the journal, never recalculated."
    purchaseExplanation(accountId: ID!, purchaseKey: ID!): PurchaseExplanation
    account(accountId: ID!): Account
    accountTimeline(accountId: ID!): [TimelineEvent!]!
    "Recorded journal vs an independent expectation (argument, or the configured expectation file)."
    reconciliation(accountId: ID!, expected: [ExpectedPurchaseInput!]): Reconciliation!
    "Re-runs the account under another policy in memory. Never written to the journal."
    simulatePolicy(accountId: ID!, policy: Policy!): PolicyComparison!
    replayCheck(accountId: ID!): ReplayCheck!
    planVersions: [PlanVersion!]!
  }

  type Mutation {
    ingestPaymentEvent(event: PaymentEventInput!): IngestResult!
    enroll(accountId: ID!, planCode: ID!, idempotencyKey: ID!, effectiveAt: DateTime): IngestResult!
    switchPlan(accountId: ID!, planCode: ID!, idempotencyKey: ID!, effectiveAt: DateTime): IngestResult!
    redeem(accountId: ID!, amountCents: Int!, idempotencyKey: ID!): IngestResult!
    resolveReview(
      accountId: ID!
      reviewId: ID!
      decision: ReviewDecision!
      decidedBy: String!
      idempotencyKey: ID!
      linkClearingId: ID
      manualPurchaseAt: DateTime
    ): IngestResult!
    postCorrection(
      accountId: ID!
      amountCents: Int!
      reason: String!
      approvedBy: String!
      idempotencyKey: ID!
      purchaseKey: ID
      references: [ID!]
    ): IngestResult!
    publishPlanVersion(input: PlanVersionInput!): PlanVersion!
  }
`;
