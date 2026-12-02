import type { FastifyPluginAsync } from 'fastify';
import type { AppContext } from '../context.ts';
import { requireApiKey } from '../http/auth.ts';
import { type ErrorDetail, notFound, validationFailed } from '../http/errors.ts';
import {
  serializeCheck,
  serializeIncident,
  serializeMonitor,
  serializeStats,
} from '../http/serializers.ts';
import {
  checksQuerySchema,
  idParamsSchema,
  monitorCreateSchema,
  monitorSchema,
  monitorTypeOf,
  monitorUpdateSchema,
  statsQuerySchema,
  statsWindows,
} from '../schemas.ts';
import type { Monitor } from '../types.ts';

/** Authenticated management API. The auth hook is scoped to this plugin only. */
export function monitorRoutes(ctx: AppContext): FastifyPluginAsync {
  return async (app) => {
    app.addHook('preHandler', requireApiKey(ctx.config.API_KEY));

    const loadMonitor = (params: unknown) => {
      const { id } = idParamsSchema.parse(params);
      const monitor = ctx.monitors.findById(id);
      if (!monitor) throw notFound('Monitor');
      return monitor;
    };

    /** SSRF check on everything the server will connect to. Needs DNS, so it runs after Zod. */
    const assertTargetsAllowed = async (monitor: Pick<Monitor, 'url' | 'webhookUrl'>) => {
      const details: ErrorDetail[] = [];
      // DNS checks only ask a resolver about the name; they never connect to it.
      const paths = monitorTypeOf(monitor.url) === 'dns' ? ['webhookUrl'] : ['url', 'webhookUrl'];
      for (const path of paths as ('url' | 'webhookUrl')[]) {
        const value = monitor[path];
        const reason = value && (await ctx.guard.reasonBlocked(value));
        if (reason) details.push({ path, message: reason });
      }
      if (details.length > 0) throw validationFailed(details);
    };

    app.get('/', async () => ({ data: ctx.monitors.list().map(serializeMonitor) }));

    app.post('/', async (request, reply) => {
      const input = monitorCreateSchema.parse(request.body);
      await assertTargetsAllowed(input);
      const monitor = ctx.monitors.create(input);
      request.log.info({ monitorId: monitor.id, name: monitor.name }, 'Monitor created');
      return reply
        .status(201)
        .header('location', `/api/monitors/${monitor.id}`)
        .send({ data: serializeMonitor(monitor) });
    });

    app.get('/:id', async (request) => ({ data: serializeMonitor(loadMonitor(request.params)) }));

    app.patch('/:id', async (request) => {
      const existing = loadMonitor(request.params);
      const patch = monitorUpdateSchema.parse(request.body);
      // Cross-field rules apply to the result, e.g. switching to tcp:// on a POST monitor.
      const { id, type: _type, createdAt: _c, updatedAt: _u, ...current } = existing;
      const merged = monitorSchema.parse({ ...current, ...patch });
      await assertTargetsAllowed(merged);
      const updated = ctx.monitors.update(id, patch);
      if (!updated) throw notFound('Monitor');
      ctx.scheduler.reschedule(id);
      return { data: serializeMonitor(updated) };
    });

    app.delete('/:id', async (request, reply) => {
      const { id } = idParamsSchema.parse(request.params);
      if (!ctx.monitors.delete(id)) throw notFound('Monitor');
      request.log.info({ monitorId: id }, 'Monitor deleted');
      return reply.status(204).send();
    });

    app.post('/:id/check', async (request) => {
      const { check, incident } = await ctx.runner.run(loadMonitor(request.params));
      return {
        data: {
          check: serializeCheck(check),
          incident: incident && { type: incident.type, ...serializeIncident(incident.incident) },
        },
      };
    });

    app.get('/:id/checks', async (request) => {
      const monitor = loadMonitor(request.params);
      const query = checksQuerySchema.parse(request.query);
      const checks = ctx.checks.list(monitor.id, {
        limit: query.limit,
        ...(query.before !== undefined && { before: query.before }),
      });
      const last = checks.at(-1);
      return {
        data: checks.map(serializeCheck),
        nextCursor: checks.length === query.limit && last ? last.id : null,
      };
    });

    app.get('/:id/stats', async (request) => {
      const monitor = loadMonitor(request.params);
      const { window } = statsQuerySchema.parse(request.query);
      const stats = ctx.checks.stats(monitor.id, Date.now() - statsWindows[window]);
      return { data: { window, ...serializeStats(stats) } };
    });

    app.get('/:id/incidents', async (request) => {
      const monitor = loadMonitor(request.params);
      return { data: ctx.incidents.listForMonitor(monitor.id).map(serializeIncident) };
    });
  };
}
