// Publishes and lists plan versions. A published version can never be changed.
import { PlanVersion, PlanVersionSchema } from '../domain/plans';
import { Clock, PlanRepository, ReadRepositories } from '../domain/ports';
import { isBefore, parseInstant, toIso } from '../domain/time';

export class PlanError extends Error {
  constructor(
    readonly code: 'IMMUTABLE_PLAN_VERSION' | 'RETROACTIVE_PLAN_VERSION' | 'INVALID_PLAN_VERSION',
    message: string,
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

const canonical = (plan: PlanVersion): string => JSON.stringify(PlanVersionSchema.parse(plan));

/** DR-09: plan versions are immutable and can only take effect from now on (no retroactive repricing). */
export class PlanService {
  constructor(
    private readonly plans: PlanRepository,
    private readonly reads: ReadRepositories,
    private readonly clock: Clock,
  ) {}

  async publish(input: unknown): Promise<{ plan: PlanVersion; created: boolean }> {
    const parsed = PlanVersionSchema.safeParse(input);

    if (!parsed.success) {
      throw new PlanError(
        'INVALID_PLAN_VERSION',
        parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }

    const plan = { ...parsed.data, effectiveFrom: toIso(parseInstant(parsed.data.effectiveFrom)) };
    const existing = await this.plans.getPlanVersion(plan.id);

    if (existing) {
      if (canonical(existing) === canonical(plan)) {
        return { plan: existing, created: false };
      }

      throw new PlanError(
        'IMMUTABLE_PLAN_VERSION',
        `plan version ${plan.id} is already published with different terms`,
      );
    }

    const now = this.clock();

    if (isBefore(plan.effectiveFrom, now)) {
      throw new PlanError(
        'RETROACTIVE_PLAN_VERSION',
        `effectiveFrom ${plan.effectiveFrom} is before now (${now})`,
      );
    }

    await this.plans.insertPlanVersion(plan, now);

    return { plan, created: true };
  }

  /** Bootstrap only (fixtures, migrations): loads historical versions without the retroactivity check. */
  async seed(versions: readonly unknown[]): Promise<void> {
    for (const input of versions) {
      const plan = PlanVersionSchema.parse(input);
      const existing = await this.plans.getPlanVersion(plan.id);

      if (!existing) {
        await this.plans.insertPlanVersion(plan, this.clock());
      } else if (canonical(existing) !== canonical(plan)) {
        throw new PlanError('IMMUTABLE_PLAN_VERSION', `plan version ${plan.id} differs from the stored one`);
      }
    }
  }

  async list(): Promise<PlanVersion[]> {
    return this.reads.listPlanVersions();
  }
}
