export function createWorkflowBatchFixture<Params>(
  createBatch: (
    batch: WorkflowInstanceCreateOptions<Params>[],
  ) => Promise<WorkflowInstance[]>,
): Workflow<Params>["createBatch"] {
  function create(
    options: WorkflowBatchCreateOptions<Params>,
  ): Promise<WorkflowBatchCreateResult>;
  function create(
    batch: WorkflowInstanceCreateOptions<Params>[],
  ): Promise<WorkflowInstance[]>;
  async function create(
    options:
      | WorkflowBatchCreateOptions<Params>
      | WorkflowInstanceCreateOptions<Params>[],
  ): Promise<WorkflowBatchCreateResult | WorkflowInstance[]> {
    if (!Array.isArray(options))
      throw new Error("test-workflow-batch-options-not-configured");
    return createBatch(options);
  }
  return create;
}

export async function unexpectedWorkflowSubscription(): Promise<never> {
  throw new Error("test-workflow-subscription-not-configured");
}
