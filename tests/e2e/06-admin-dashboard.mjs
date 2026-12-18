// Admin dashboard numbers against known sales and stock: change handed back is not a return (A1),
// empty branches are not counted as out of stock (A2), and one branch or several branches (branch_ids).
import { ok, call, sleep, log, group, finish } from './lib.mjs'
process.env.SUITE ||= 'admin-dashboard'


// Data was seeded before the API started (pglite/seed-admin-dashboard.mjs); ids come in through SEED.
const { A, B, L1, L2 } = JSON.parse(process.env.SEED)
const AT = (await call('POST', '/auth/login', { id: 'dana@dash.example', password: 'Adm1n!pass#2' })).d
const TOKEN = AT?.token || AT?.accessToken
const today = new Date().toISOString().slice(0, 10)
const shiftDay = (iso, days) => new Date(Date.parse(iso) + days * 86400000).toISOString().slice(0, 10)
const dash = (q = '') => call('GET', `/admin/dashboard?from=${today}&to=${today}${q}`, null, TOKEN)

group('all branches')
const all = await dash()
ok(all.s === 200, 'dashboard loads for all branches')
ok(all.d.kpis.totalSale.transactions === 4, `Total Sale = transactions in the selected range (4), got ${all.d.kpis.totalSale?.transactions}`)
ok(all.d.kpis.todayEarning.value === 3344, `Today Earning = 1000 + 1644 + (500 - 100) + 300 = 3344, got ${all.d.kpis.todayEarning.value}`)
ok(all.d.branchInventoryStatus.summary.criticalAlerts === 1, `critical alerts = 1 out of stock at Alpha (the low item is not critical), got ${all.d.branchInventoryStatus.summary.criticalAlerts}`)
const gamma = all.d.branchInventoryStatus.branchBreakdown.find((b) => b.branchName === 'Gamma')
ok(gamma.totalSkus === 0 && gamma.outOfStock === 0 && gamma.healthScore === null, 'empty branch: 0 SKUs, 0 out of stock, health N/A (not 100)')
const alpha = all.d.branchInventoryStatus.branchBreakdown.find((b) => b.branchName === 'Alpha')
ok(alpha.totalSkus === 3 && alpha.outOfStock === 1 && alpha.healthScore === 33.3, `Alpha: 3 SKUs, 1 out, health 33.3, got ${alpha.totalSkus}/${alpha.outOfStock}/${alpha.healthScore}`)
ok(all.d.branches.length === 4, 'branch list = all branches + the All entry')

group('one branch')
const one = await dash(`&branchId=${A}`)
ok(one.s === 200 && one.d.kpis.todayEarning.value === 3044, `Alpha only: 1000 + 1644 + 400 = 3044, got ${one.d.kpis?.todayEarning?.value}`)
ok(one.d.filters.branchId === A && one.d.filters.branchIds.length === 1, 'one branch reported as the single filter')

group('several branches (branch_ids)')
const two = await dash(`&branch_ids=${A},${B}`)
ok(two.s === 200 && two.d.kpis.todayEarning.value === 3344, `Alpha + Beta = 3344, got ${two.d.kpis?.todayEarning?.value}`)
ok(two.d.branchInventoryStatus.branchBreakdown.length === 2, 'stock table lists only the chosen branches')
ok((await dash(`&branch_ids=${A},00000000-0000-0000-0000-000000000000`)).s === 404, 'a branch outside the company gives 404')

group('one branch view (branch detail)')
const detail = await call('GET', `/admin/dashboard/branch/${A}?from=${today}&to=${today}`, null, TOKEN)
ok(detail.s === 200 && detail.d.branch.name === 'Alpha', 'branch detail loads for Alpha')
const dayA = detail.d.daily[0]
ok(dayA.revenue === 3044, `Alpha net revenue today = 1000 + 1644 + 400 = 3044, got ${dayA.revenue}`)
ok(dayA.average === 1672, `average of Alpha (3044) and Beta (300) = 1672, got ${dayA.average}`)
const heatSum = detail.d.heatmap.reduce((sum, cell) => sum + cell.avgRevenue, 0)
ok(heatSum === 3044, `heatmap squares add up to Alpha net revenue 3044, got ${heatSum}`)
const cashiers = detail.d.cashiers
ok(cashiers[0]?.fullName === 'Ali' && cashiers[0].itemCount === 2 && cashiers[0].revenue === 1000, `top cashier is Ali: 2 items, 1000 revenue, got ${JSON.stringify(cashiers[0])}`)
ok(cashiers.some((c) => c.fullName === 'Sara' && c.saleCount === 1 && c.itemCount === 0), 'Sara is listed with her 1 sale and 0 items')
ok(cashiers.reduce((sum, c) => sum + c.itemCount, 0) === 2, 'items add up to 2 (exchanges and cashier-less sales excluded)')
ok(cashiers.every((c) => c.fullName !== 'Unknown cashier'), 'every listed cashier has a name')
ok(detail.d.products.top[0]?.productName === 'A-OK' && detail.d.products.top[0].units === 2 && detail.d.products.top[0].revenue === 1000, 'top product at Alpha is A-OK: 2 units, 1000')
ok(detail.d.products.lowest.length === 0, 'only one product sold at Alpha, so no separate lowest list')
ok(detail.d.pendingLeaves.items.length === 1 && detail.d.pendingLeaves.companyPendingCount === 2, 'seed: Alpha has 1 pending leave, company has 2 (Alpha and Beta)')
const beta = await call('GET', `/admin/dashboard/branch/${B}?from=${today}&to=${today}`, null, TOKEN)
ok(beta.d.daily[0].revenue === 300 && beta.d.daily[0].average === 1672, 'Beta: revenue 300, same company average 1672')
ok((await call('GET', `/admin/dashboard/branch/00000000-0000-0000-0000-000000000000?from=${today}&to=${today}`, null, TOKEN)).s === 404, 'branch outside the company gives 404')

ok(detail.d.companyMarginPct === 38, `company margin today = item profit 1270 / net sales 3344 = 38.0 %, got ${detail.d.companyMarginPct}`)
const emp = detail.d.employees
ok(emp.length === 3 && emp.map((e) => e.name).join(',') === 'Ali,Sara,Omar', `Alpha top staff are Ali, Sara, Omar (Zed is at Beta), got ${emp.map((e) => e.name).join(',')}`)
ok(emp[0].score === 90 && emp[0].companyRank === 2 && emp[0].companyTotal === 4, `Ali: score 90, rank 2 of 4 in company, got ${emp[0]?.score} ${emp[0]?.companyRank}/${emp[0]?.companyTotal}`)
ok(emp[0].revenue === 1000, `Ali handled 1000 of sales, got ${emp[0]?.revenue}`)
const betaEmp = (await call('GET', `/admin/dashboard/branch/${B}?from=${today}&to=${today}`, null, TOKEN)).d.employees
ok(betaEmp.length === 1 && betaEmp[0].name === 'Zed' && betaEmp[0].companyRank === 1, 'Beta: only Zed, ranked 1 of 4 in company')

group('employee ranking follows the selected range')
const longRange = await call('GET', `/admin/dashboard/branch/${A}?from=${shiftDay(today, -40)}&to=${today}`, null, TOKEN)
const longEmp = longRange.d.employees
ok(longEmp.map((e) => e.name).join(',') === 'Old,Ali,Sara,Omar', `40-day range: Old (99, scored 40 days ago) ranks first, got ${longEmp.map((e) => e.name).join(',')}`)
const ali = longEmp.find((e) => e.name === 'Ali')
ok(ali?.companyRank === 3 && ali?.companyTotal === 5, `40-day range: Ali is 3 of 5 in company, got ${ali?.companyRank} of ${ali?.companyTotal}`)
ok(emp.every((e) => e.name !== 'Old'), 'today only: Old (scored 40 days ago) is not ranked')

group('all branches extras (company endpoint)')
const co = await call('GET', `/admin/dashboard/company?from=${today}&to=${today}`, null, TOKEN)
ok(co.s === 200, 'company endpoint loads')
const coBranches = co.d.daily.branches
ok(coBranches[0]?.name === 'Alpha' && coBranches[0].revenue === 3044 && coBranches[0].saleCount === 3, `daily by branch: Alpha first with 3044 from 3 sales, got ${coBranches[0]?.name} ${coBranches[0]?.revenue} ${coBranches[0]?.saleCount}`)
ok(coBranches[1]?.name === 'Beta' && coBranches[1].revenue === 300, 'daily by branch: Beta second with 300')
ok(co.d.daily.days.length === 1 && co.d.daily.days[0].total === 3344, `day net total = 3344, got ${co.d.daily.days[0]?.total}`)
ok(co.d.products.top[0]?.productName === 'A-OK' && co.d.products.top[0].revenue === 1000 && co.d.products.top[0].branches[0].branchName === 'Alpha', 'top product A-OK 1000, split by branch (Alpha)')
ok(co.d.employees.map((e) => e.name).join(',') === 'Zed,Ali,Sara,Omar', `company top staff by score: Zed, Ali, Sara, Omar; got ${co.d.employees.map((e) => e.name).join(',')}`)
ok(co.d.pendingLeaves.total === 2 && co.d.pendingLeaves.companyPendingCount === 2 && co.d.pendingLeaves.items[0].startDate === shiftDay(today, 5), 'needs attention: 2 waiting, soonest start date first, plain date')
const coBeta = await call('GET', `/admin/dashboard/company?from=${today}&to=${today}&branch_ids=${B}`, null, TOKEN)
ok(coBeta.d.daily.branches.length === 1 && coBeta.d.daily.branches[0].name === 'Beta', 'branch_ids filter: only Beta in the daily list')
ok(coBeta.d.employees.length === 1 && coBeta.d.employees[0].name === 'Zed' && coBeta.d.pendingLeaves.total === 1, 'branch_ids filter: Zed only; Beta has 1 waiting request')

group('approve and reject leave requests')
const leaveDetail = (b) => call('GET', `/admin/dashboard/branch/${b}?from=${today}&to=${today}`, null, TOKEN)
const before = await leaveDetail(A)
ok(before.d.pendingLeaves.items.length === 1 && before.d.pendingLeaves.companyPendingCount === 2, `before: Alpha 1 waiting, company 2, got ${before.d.pendingLeaves.items.length}/${before.d.pendingLeaves.companyPendingCount}`)
ok(before.d.pendingLeaves.items[0]?.startDate === shiftDay(today, 5) && before.d.pendingLeaves.items[0]?.endDate === shiftDay(today, 6), `leave dates are plain YYYY-MM-DD, got ${before.d.pendingLeaves.items[0]?.startDate}`)
const rejectNoReason = await call('PATCH', `/admin/leaves/${L1}/decide`, { status: 'rejected' }, TOKEN)
ok(rejectNoReason.s === 200, `reject without a reason is allowed (dev notes: optional), got ${rejectNoReason.s}`)
const again = await call('PATCH', `/admin/leaves/${L1}/decide`, { status: 'approved' }, TOKEN)
ok(again.s === 400, `second decision on the same leave is refused (400), got ${again.s}`)
const afterA = await leaveDetail(A)
ok(afterA.d.pendingLeaves.items.length === 0 && afterA.d.pendingLeaves.companyPendingCount === 1, 'after reject: Alpha 0 waiting, company 1')
const approveB = await call('PATCH', `/admin/leaves/${L2}/decide`, { status: 'approved' }, TOKEN)
ok(approveB.s === 200, `approve Beta leave (200), got ${approveB.s}`)
const afterB = await leaveDetail(B)
ok(afterB.d.pendingLeaves.companyPendingCount === 0, 'after approve: no leave requests waiting in the company')

finish()
