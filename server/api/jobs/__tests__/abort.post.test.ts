import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetJobRoute, route } from './route-unit-fixture';

const provider = { getJob: vi.fn(), abortJob: vi.fn(), updateJob: vi.fn() };
const emitMock = vi.fn();
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
vi.mock('../../../utils/background-jobs/viewers', () => ({ emitJobStatus: (...args: unknown[]) => emitMock(...args) }));

let abortModule: typeof import('../[id]/abort.post');

describe('abort route workflow projection', () => {
    beforeEach(async () => {
        resetJobRoute();
        for (const mock of Object.values(provider)) mock.mockReset();
        emitMock.mockReset();
        route.getJobProvider.mockResolvedValue(provider);
        route.getRouterParam.mockReturnValue('job-1');
        abortModule = await import('../[id]/abort.post');
    });
    afterEach(() => vi.unstubAllGlobals());

    const job = () => ({ id: 'job-1', status: 'streaming', content: '', chunksReceived: 0,
        execution: { workspaceId: 'workspace-1' },
        workflow_state: { executionState: 'running', currentNodeId: 'node-1', version: 1 } });

    it.each(['rejected', 'throws', 'complete'] as const)(
        'does not persist or emit a stopped workflow when abort %s', async (outcome) => {
            const current = job();
            provider.getJob.mockResolvedValue(current);
            if (outcome === 'throws') provider.abortJob.mockRejectedValueOnce(new Error('unavailable'));
            else provider.abortJob.mockImplementationOnce(async () => {
                if (outcome === 'complete') current.status = 'complete';
                return false;
            });
            const result = await abortModule.default({} as never);
            expect(result).toMatchObject({ aborted: false,
                state: outcome === 'throws' ? 'abort_error' : outcome === 'complete' ? 'already_terminal' : 'abort_rejected' });
            expect(provider.updateJob).not.toHaveBeenCalled();
            expect(emitMock).not.toHaveBeenCalled();
            expect(current.workflow_state.executionState).toBe('running');
        }
    );

    it('projects stopped only after confirmed cancellation, without mutating the original snapshot', async () => {
        const current = job();
        provider.getJob.mockResolvedValue(current);
        provider.abortJob.mockImplementationOnce(async () => { current.status = 'aborted'; return true; });
        const result = await abortModule.default({} as never);
        expect(result).toMatchObject({ aborted: true, workflow_state: { executionState: 'stopped' } });
        expect(provider.updateJob).not.toHaveBeenCalled();
        expect(current.workflow_state.executionState).toBe('running');
        expect(emitMock).toHaveBeenCalledWith('job-1', 'aborted',
            expect.objectContaining({ workflow_state: expect.objectContaining({ executionState: 'stopped' }) }));
    });

    it('keeps workflow progress committed while cancellation was in flight', async () => {
        const original = job();
        const latest = {
            ...original, status: 'aborted', content: 'Finished first node', reasoning: '', chunksReceived: 2,
            attempts: 3, completedAt: 1234,
            workflow_state: {
                executionState: 'running', currentNodeId: 'node-2', version: 4,
                nodeStates: { 'node-1': { status: 'complete', output: 'Saved node output' } },
            },
        };
        provider.getJob.mockResolvedValueOnce(original).mockResolvedValueOnce(latest);
        provider.abortJob.mockResolvedValueOnce(true);

        const result = await abortModule.default({} as never);

        const stopped = {
            executionState: 'stopped', version: 5, failedNodeId: 'node-2',
            nodeStates: { 'node-1': { status: 'complete', output: 'Saved node output' } },
        };
        expect(result).toMatchObject({ aborted: true, workflow_state: stopped });
        expect(emitMock).toHaveBeenCalledWith('job-1', 'aborted', expect.objectContaining({
            content: latest.content, workflow_state: expect.objectContaining(stopped),
        }));
        expect(original.workflow_state.version).toBe(1);
        expect(latest.workflow_state.version).toBe(4);
    });
});
