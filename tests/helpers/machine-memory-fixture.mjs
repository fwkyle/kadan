// 맥 메모리 읽기의 가짜 출력. readMachineMemory(sysctl 여섯 키)와 readMemoryBreakdown(vm_stat)이 받는 원문 꼴이다.
// 스왑 줄의 free는 일부러 used와 다른 값으로 둔다: 판정·표시가 free를 읽으면 시험에서 드러난다.
export const sysctlText = ({segments = 400, limit = 1000, pages = 200, pageLimit = 1000, pressure = 1,
  swapUsedM = 256} = {}) => [
  `kern.memorystatus_vm_pressure_level: ${pressure}`,
  `vm.swapusage: total = 9216.00M  used = ${swapUsedM.toFixed(2)}M  free = 1536.94M  (encrypted)`,
  `vm.compressor.segment.total: ${segments}`, `vm.compressor.segment.limit: ${limit}`,
  `vm.compressor.pages_compressed: ${pages}`, `vm.compressor.pages_compressed_limit: ${pageLimit}`,
].join('\n') + '\n';

// 2026-12-02 15:36 이 맥의 실측 꼴(36GiB, 16KiB 쪽). 사용 1,991,419쪽 → 여유 367,877쪽 = 5.61GiB.
export const VM_STAT_TOTAL_BYTES = 38654705664;
export const VM_STAT_FREE_BYTES = 367877 * 16384;
export const vmStatText = ({active = 450841, inactive = 438636, speculative = 12011, wired = 357265,
  purgeable = 4, external = 310259, compressed = 1042929} = {}) => [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                                     3990.',
  `Pages active:                                 ${active}.`,
  `Pages inactive:                               ${inactive}.`,
  `Pages speculative:                             ${speculative}.`,
  'Pages throttled:                                   0.',
  `Pages wired down:                             ${wired}.`,
  `Pages purgeable:                                   ${purgeable}.`,
  '"Translation faults":                    29263870050.',
  `File-backed pages:                            ${external}.`,
  'Anonymous pages:                              591229.',
  'Pages stored in compressor:                  3998246.',
  `Pages occupied by compressor:                ${compressed}.`,
].join('\n') + '\n';

// collectResources·명령에 넣는 가짜 spawn. 부른 명령을 calls에 남긴다. 다른 명령은 빈 성공이다.
export function memorySpawn({sysctl = sysctlText(), vmStat = vmStatText(), calls = []} = {}) {
  return (command, args) => {
    calls.push({command, args});
    if (command === '/usr/sbin/sysctl') return {status: 0, stdout: sysctl};
    if (command === '/usr/bin/vm_stat') return {status: 0, stdout: vmStat};
    return {status: 0, stdout: ''};
  };
}
