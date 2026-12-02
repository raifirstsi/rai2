export type SchedulerLaneName = "realtime_chat" | "team_workflow" | "background_cron";

interface LaneState {
  concurrency: number;
  active: number;
  completed: number;
  errors: number;
  queue: Array<() => void>;
}

const DEFAULT_CONCURRENCY: Record<SchedulerLaneName, number> = {
  realtime_chat: 8,
  team_workflow: 4,
  background_cron: 2,
};

const lanes: Record<SchedulerLaneName, LaneState> = {
  realtime_chat: { concurrency: DEFAULT_CONCURRENCY.realtime_chat, active: 0, completed: 0, errors: 0, queue: [] },
  team_workflow: { concurrency: DEFAULT_CONCURRENCY.team_workflow, active: 0, completed: 0, errors: 0, queue: [] },
  background_cron: { concurrency: DEFAULT_CONCURRENCY.background_cron, active: 0, completed: 0, errors: 0, queue: [] },
};

function pump(laneName: SchedulerLaneName): void {
  const lane = lanes[laneName];
  while (lane.active < lane.concurrency && lane.queue.length > 0) {
    const next = lane.queue.shift()!;
    next();
  }
}

export function setLaneConcurrencyForTest(laneName: SchedulerLaneName, concurrency: number): void {
  lanes[laneName].concurrency = Math.max(1, Math.min(32, concurrency));
}

export function enqueueInLane<T>(laneName: SchedulerLaneName, fn: () => Promise<T>): Promise<T> {
  const lane = lanes[laneName];
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      lane.active += 1;
      Promise.resolve()
        .then(fn)
        .then((val) => {
          lane.completed += 1;
          resolve(val);
        })
        .catch((err) => {
          lane.errors += 1;
          reject(err);
        })
        .finally(() => {
          lane.active -= 1;
          pump(laneName);
        });
    };
    if (lane.active < lane.concurrency) {
      run();
    } else {
      lane.queue.push(run);
    }
  });
}

export function getSchedulerLaneStats(): Record<
  SchedulerLaneName,
  { concurrency: number; active: number; queued: number; completed: number; errors: number }
> {
  return {
    realtime_chat: {
      concurrency: lanes.realtime_chat.concurrency,
      active: lanes.realtime_chat.active,
      queued: lanes.realtime_chat.queue.length,
      completed: lanes.realtime_chat.completed,
      errors: lanes.realtime_chat.errors,
    },
    team_workflow: {
      concurrency: lanes.team_workflow.concurrency,
      active: lanes.team_workflow.active,
      queued: lanes.team_workflow.queue.length,
      completed: lanes.team_workflow.completed,
      errors: lanes.team_workflow.errors,
    },
    background_cron: {
      concurrency: lanes.background_cron.concurrency,
      active: lanes.background_cron.active,
      queued: lanes.background_cron.queue.length,
      completed: lanes.background_cron.completed,
      errors: lanes.background_cron.errors,
    },
  };
}

export function resetSchedulerLanesForTest(): void {
  for (const key of ["realtime_chat", "team_workflow", "background_cron"] as const) {
    lanes[key] = { concurrency: DEFAULT_CONCURRENCY[key], active: 0, completed: 0, errors: 0, queue: [] };
  }
}
