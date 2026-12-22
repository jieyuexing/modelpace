const PRESSURE_KINDS = ['memory', 'cpu', 'io', 'disk'];
const PRESSURE_LEVELS = ['none', 'elevated', 'severe'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLabel = (value) => typeof value === 'string' && value.trim().length > 0;
const isNonNegative = (value) => Number.isFinite(value) && value >= 0;
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isPercent = (value) => isNonNegative(value) && value <= 100;

function requireField(valid, path, expected) {
  if (!valid) throw new Error(`${path} must be ${expected}`);
}

/** 校验并提取 t3_environment_read 中会用于提示的字段。 */
export function parseMachineReadings(value = []) {
  requireField(Array.isArray(value), 'machines', 'an array of t3_environment_read results');
  return value.map((entry, index) => {
    const path = `machines[${index}]`;
    requireField(isObject(entry), path, 'an object');
    requireField(isLabel(entry.environmentId), `${path}.environmentId`, 'a non-empty string');
    requireField(isLabel(entry.label), `${path}.label`, 'a non-empty string');
    const identity = { environmentId: entry.environmentId, label: entry.label };
    if (entry.machine === undefined) return { ...identity, reading: null };

    const machine = entry.machine;
    const field = `${path}.machine`;
    requireField(isObject(machine), field, 'an object');
    requireField(isObject(machine.pressure), `${field}.pressure`, 'an object');
    for (const kind of PRESSURE_KINDS) {
      requireField(PRESSURE_LEVELS.includes(machine.pressure[kind]), `${field}.pressure.${kind}`, 'none, elevated, or severe');
    }
    requireField(isCount(machine.cpuCount), `${field}.cpuCount`, 'a non-negative integer');
    requireField(machine.cpuUsedPercent === null || isPercent(machine.cpuUsedPercent), `${field}.cpuUsedPercent`, 'a number from 0 to 100 or null');
    requireField(isNonNegative(machine.memoryTotalGb), `${field}.memoryTotalGb`, 'a non-negative number');
    requireField(isNonNegative(machine.memoryAvailableGb) && machine.memoryAvailableGb <= machine.memoryTotalGb,
      `${field}.memoryAvailableGb`, 'a non-negative number at most memoryTotalGb');
    if (machine.diskFreeGb !== undefined && machine.diskFreeGb !== null) {
      requireField(isNonNegative(machine.diskFreeGb), `${field}.diskFreeGb`, 'a non-negative number or null');
    }
    return {
      ...identity,
      reading: {
        pressure: machine.pressure,
        cpuCount: machine.cpuCount,
        cpuUsedPercent: machine.cpuUsedPercent,
        memoryAvailablePercent: memoryPercent(machine.memoryAvailableGb, machine.memoryTotalGb),
      },
    };
  });
}

function memoryPercent(available, total) {
  return isNonNegative(available) && Number.isFinite(total) && total > 0 && available <= total
    ? (available / total) * 100
    : null;
}

function normalizeHostResources(resources) {
  if (!isObject(resources)) return null;
  const cpu = resources.cpuUtilization;
  const cpuCount = isCount(resources.cpuCount) ? resources.cpuCount : null;
  const cpuUsedPercent = isNonNegative(cpu) && cpu <= 1 ? cpu * 100 : null;
  const memoryAvailablePercent = memoryPercent(resources.availableMemoryBytes, resources.totalMemoryBytes);
  const sampledAt = isCount(resources.sampledAt) ? resources.sampledAt : null;
  if ([cpuCount, cpuUsedPercent, memoryAvailablePercent, sampledAt].every((value) => value === null)) return null;
  return { cpuCount, cpuUsedPercent, memoryAvailablePercent, sampledAt };
}

function assessMachine({ environmentId, label }, reading) {
  const { cpuCount = null, cpuUsedPercent = null, memoryAvailablePercent = null, sampledAt = null, pressure } = reading ?? {};
  const reasons = [];
  for (const kind of PRESSURE_KINDS) {
    const level = pressure?.[kind];
    if (level === 'elevated' || level === 'severe') reasons.push(`${kind} pressure is ${level}.`);
  }
  if (cpuUsedPercent !== null && cpuUsedPercent >= 90) reasons.push('CPU usage is at least 90%.');
  if (memoryAvailablePercent !== null && memoryAvailablePercent < 10) reasons.push('Available memory is below 10%.');
  const busy = reasons.length > 0 ? true : cpuUsedPercent === null && memoryAvailablePercent === null ? null : false;
  return { environmentId, label, busy, reasons, cpuCount, cpuUsedPercent, memoryAvailablePercent, sampledAt };
}

function findRoomiest(others) {
  let roomiest = null;
  let bestScore = -1;
  for (const machine of others) {
    const { busy, cpuCount, cpuUsedPercent, memoryAvailablePercent } = machine;
    if (busy !== false || !(cpuCount > 0) || cpuUsedPercent === null || memoryAvailablePercent === null) continue;
    const score = cpuCount * (1 - cpuUsedPercent / 100) * (memoryAvailablePercent / 100);
    if (score > bestScore) {
      bestScore = score;
      roomiest = machine;
    }
  }
  return roomiest;
}

function inlineLabel(label) {
  return label.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ');
}

export function formatMachineHint({ local, others, roomiest }, { lang = 'en' } = {}) {
  if (local?.busy !== true) return null;
  const zh = lang === 'zh';
  const host = local.label ? inlineLabel(local.label) : zh ? '本机' : 'This machine';
  const quota = zh
    ? '账号建议基于本机额度，换机器前请确认目标机器有对应的提供方和项目。'
    : '(the account recommendation uses local quota, so verify the provider and project before switching).';
  if (roomiest) {
    const destination = inlineLabel(roomiest.label);
    return zh
      ? `${host}繁忙，构建或全量测试等重命令可以考虑放到较空闲的 ${destination}，${quota}`
      : `${host} is busy, so consider running heavy commands such as builds or full test suites on ${destination} ${quota}`;
  }
  if (others.length === 0) {
    return zh
      ? `${host}繁忙，可以用 t3_environment_links 和 t3_environment_read 查看其他机器，再通过 machines 传入读数，${quota}`
      : `${host} is busy, so use t3_environment_links and t3_environment_read to check other machines and pass their readings as machines ${quota}`;
  }
  const allBusy = others.every((machine) => machine.busy === true);
  return zh
    ? `${host}繁忙，${allBusy ? '其他机器也都繁忙' : '其他机器暂未确认有足够空闲资源'}，${quota}`
    : `${host} is busy and ${allBusy ? 'all other machines are also busy' : 'no other machine has confirmed spare capacity'} ${quota}`;
}

export function summarizeMachines(environment, hostResources, linked) {
  const environmentId = isLabel(environment?.environmentId) ? environment.environmentId : null;
  const localFallback = linked.find((entry) => entry.environmentId === environmentId);
  const localReading = normalizeHostResources(hostResources) ?? localFallback?.reading;
  const otherEntries = linked.filter((entry) => entry.environmentId !== environmentId);
  if (!localReading && !otherEntries.some((entry) => entry.reading)) return null;

  const label = isLabel(environment?.label) ? environment.label : localFallback?.label ?? null;
  const local = environmentId || label || localReading ? assessMachine({ environmentId, label }, localReading) : null;
  const others = otherEntries.map((entry) => assessMachine(entry, entry.reading));
  const machines = { local, others, roomiest: findRoomiest(others) };
  return { ...machines, hint: formatMachineHint(machines) };
}
