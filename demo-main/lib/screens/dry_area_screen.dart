import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:intl/intl.dart';
import '../models/models.dart';
import '../providers/providers.dart';
import '../widgets/hover_glow_card.dart';
import '../widgets/responsive.dart';

/// Industrial SCADA Dashboard for the Dry Area (Grabber / Cuber / Pallet Handling & Packaging).
class DryAreaScreen extends StatelessWidget {
  const DryAreaScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Consumer<CompanyProvider>(
      builder: (context, provider, _) {
        final dry = provider.dryArea;
        final stats = provider.stats;
        final company = provider.selectedCompany;

        return RefreshIndicator(
          onRefresh: () async => provider.refreshData(),
          child: SingleChildScrollView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(16),
            child: ResponsiveCenter(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  _buildConnectionBanner(context, provider, dry),
                  const SizedBox(height: 12),
                  _buildDryAreaHeader(context, company, dry),
                  const SizedBox(height: 20),
                  _buildProcessFlowPipeline(context, dry),
                  const SizedBox(height: 20),
                  _buildPrimaryKpiGrid(context, dry),
                  const SizedBox(height: 20),
                  _buildPackagingAnalyticsPanel(context, dry, stats),
                  const SizedBox(height: 20),
                  _buildDryAreaDailyChart(context, provider, dry),
                  const SizedBox(height: 20),
                  _buildOpcTelemetryTable(context, dry),
                  const SizedBox(height: 24),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _buildConnectionBanner(BuildContext context, CompanyProvider provider, DryAreaData dry) {
    final isLive = provider.isPlcConnected && !provider.isDataStale;
    final color = isLive ? Colors.green : Colors.orange;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: color.withValues(alpha: 0.35)),
      ),
      child: Row(
        children: [
          Container(
            width: 8,
            height: 8,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              isLive
                  ? 'Live — Dry Area OPC-UA (5 Nodes) • DB-First Persistent'
                  : 'Offline — Showing last persisted Dry Area telemetry',
              style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.w600),
            ),
          ),
          if (dry.persistedInDb)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
              decoration: BoxDecoration(
                color: Colors.teal.withValues(alpha: 0.15),
                borderRadius: BorderRadius.circular(12),
              ),
              child: const Text(
                'DB SYNCED',
                style: TextStyle(color: Colors.teal, fontSize: 10, fontWeight: FontWeight.bold),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildDryAreaHeader(BuildContext context, Company? company, DryAreaData dry) {
    return Container(
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [Color(0xFF0F2942), Color(0xFF1D4E73), Color(0xFF0E7490)],
        ),
        borderRadius: BorderRadius.circular(14),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF0F2942).withValues(alpha: 0.25),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: Colors.white.withValues(alpha: 0.15),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: Colors.white.withValues(alpha: 0.25)),
            ),
            child: const Icon(Icons.precision_manufacturing, color: Colors.white, size: 32),
          ),
          const SizedBox(width: 16),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      '${company?.name ?? 'SLV'} — Dry Area Line',
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 19,
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                      decoration: BoxDecoration(
                        color: Colors.amber.withValues(alpha: 0.22),
                        borderRadius: BorderRadius.circular(20),
                        border: Border.all(color: Colors.amber.withValues(alpha: 0.6)),
                      ),
                      child: const Text(
                        'DRY AREA • GRABBER & PACKAGING',
                        style: TextStyle(
                          color: Colors.amberAccent,
                          fontSize: 10,
                          fontWeight: FontWeight.bold,
                          letterSpacing: 0.5,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 5),
                Text(
                  '${company?.location ?? 'BM6 ECO'} • Curing Rack Unloading, Grabber Picking & Block Packaging',
                  style: TextStyle(color: Colors.white.withValues(alpha: 0.85), fontSize: 12.5),
                ),
              ],
            ),
          ),
          const SizedBox(width: 12),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                decoration: BoxDecoration(
                  color: dry.isActive
                      ? Colors.greenAccent.withValues(alpha: 0.2)
                      : Colors.white.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: dry.isActive ? Colors.greenAccent : Colors.white38,
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.circle,
                      size: 8,
                      color: dry.isActive ? Colors.greenAccent : Colors.white70,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      dry.isActive ? 'ACTIVE' : 'STANDBY',
                      style: TextStyle(
                        color: dry.isActive ? Colors.greenAccent : Colors.white,
                        fontSize: 11,
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '${_fmt(dry.totalPackagingCount)} Packs',
                style: const TextStyle(color: Colors.white, fontSize: 18, fontWeight: FontWeight.bold),
              ),
              Text(
                'S7-1500 PLC_1',
                style: TextStyle(color: Colors.white.withValues(alpha: 0.7), fontSize: 11),
              ),
            ],
          ),
        ],
      ),
    );
  }

  /// Industrial 3-stage pipeline visualization: Pallets Picked -> Grabber Picking -> Packaging Output
  Widget _buildProcessFlowPipeline(BuildContext context, DryAreaData dry) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final isMobile = Responsive.isMobile(context);

    final stages = [
      _StageInfo(
        step: 'STAGE 1',
        title: 'Pallet Unloading',
        metric: '${_fmt(dry.palletsPicked)} Pallets',
        subtitle: dry.blocksPerPallet > 0
            ? '~${dry.blocksPerPallet.toStringAsFixed(1)} blocks/pallet'
            : 'Node ns=4;i=805',
        icon: Icons.layers_outlined,
        color: const Color(0xFF0284C7),
      ),
      _StageInfo(
        step: 'STAGE 2',
        title: 'Grabber Picking',
        metric: '${_fmt(dry.totalPickingBlocks)} Blocks',
        subtitle: '${_fmt(dry.blocksPerGrabber)} blk/pick • ${_fmt(dry.grabberPicks)} picks',
        icon: Icons.precision_manufacturing_outlined,
        color: const Color(0xFFD97706),
      ),
      _StageInfo(
        step: 'STAGE 3',
        title: 'Packaging Output',
        metric: '${_fmt(dry.totalPackagingBlocks)} Blocks',
        subtitle: '${_fmt(dry.totalPackagingCount)} packs (${_fmt(dry.blocksPerPack)} blk/pack)',
        icon: Icons.inventory_2_outlined,
        color: const Color(0xFF059669),
      ),
    ];

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1E293B) : Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: isDark ? Colors.white12 : Colors.blueGrey.withValues(alpha: 0.15)),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: isDark ? 0.25 : 0.04),
            blurRadius: 8,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.account_tree_outlined, size: 18, color: Color(0xFF0E7490)),
              const SizedBox(width: 8),
              const Text(
                'Dry Area Material Flow',
                style: TextStyle(fontSize: 15, fontWeight: FontWeight.bold),
              ),
              const Spacer(),
              Text(
                'Curing → Grabber → Pack',
                style: TextStyle(fontSize: 11, color: Colors.grey[500], fontWeight: FontWeight.w500),
              ),
            ],
          ),
          const SizedBox(height: 14),
          if (isMobile)
            Column(
              children: [
                for (int i = 0; i < stages.length; i++) ...[
                  _buildStageBox(context, stages[i]),
                  if (i < stages.length - 1)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 4),
                      child: Icon(Icons.arrow_downward, size: 18, color: Colors.grey),
                    ),
                ],
              ],
            )
          else
            Row(
              children: [
                for (int i = 0; i < stages.length; i++) ...[
                  Expanded(child: _buildStageBox(context, stages[i])),
                  if (i < stages.length - 1)
                    const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 8),
                      child: Icon(Icons.arrow_forward_rounded, size: 22, color: Colors.grey),
                    ),
                ],
              ],
            ),
        ],
      ),
    );
  }

  Widget _buildStageBox(BuildContext context, _StageInfo stage) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: stage.color.withValues(alpha: isDark ? 0.14 : 0.07),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: stage.color.withValues(alpha: 0.35)),
      ),
      child: Row(
        children: [
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: stage.color.withValues(alpha: 0.18),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Icon(stage.icon, color: stage.color, size: 22),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '${stage.step} • ${stage.title}',
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    color: stage.color,
                    letterSpacing: 0.4,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  stage.metric,
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
                ),
                const SizedBox(height: 2),
                Text(
                  stage.subtitle,
                  style: TextStyle(fontSize: 11, color: Colors.grey[600]),
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 5 Primary KPI cards mapping 1:1 to the 5 verified Dry Area S7-1500 OPC-UA nodes.
  Widget _buildPrimaryKpiGrid(BuildContext context, DryAreaData dry) {
    final isMobile = Responsive.isMobile(context);
    final crossAxisCount = isMobile ? 2 : (Responsive.isDesktop(context) ? 5 : 3);

    final cards = [
      _DryKpiSpec(
        title: 'Blocks / Grabber Pick',
        value: _fmt(dry.blocksPerGrabber),
        unit: 'blocks / pick',
        nodeId: 'ns=4;i=791',
        icon: Icons.grid_view_rounded,
        color: const Color(0xFF7C3AED),
      ),
      _DryKpiSpec(
        title: 'Pallets Picked Up',
        value: _fmt(dry.palletsPicked),
        unit: 'pallets',
        nodeId: 'ns=4;i=805',
        icon: Icons.layers,
        color: const Color(0xFF0284C7),
      ),
      _DryKpiSpec(
        title: 'Grabber Picking Blocks',
        value: _fmt(dry.totalPickingBlocks),
        unit: 'as of now (${_fmt(dry.grabberPicks)} picks)',
        nodeId: 'ns=4;i=792',
        icon: Icons.precision_manufacturing,
        color: const Color(0xFFD97706),
      ),
      _DryKpiSpec(
        title: 'Packaging Block Count',
        value: _fmt(dry.totalPackagingBlocks),
        unit: 'packaged blocks',
        nodeId: 'ns=4;i=794',
        icon: Icons.view_in_ar_rounded,
        color: const Color(0xFF059669),
      ),
      _DryKpiSpec(
        title: 'Packaging Count',
        value: _fmt(dry.totalPackagingCount),
        unit: dry.blocksPerPack > 0 ? 'packs (${_fmt(dry.blocksPerPack)} blk/pack)' : 'packs',
        nodeId: 'ns=4;i=793',
        icon: Icons.inventory_2,
        color: const Color(0xFF0E7490),
      ),
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text(
          'Live Dry Area Production KPIs',
          style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold),
        ),
        const SizedBox(height: 12),
        GridView.builder(
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: crossAxisCount,
            crossAxisSpacing: 12,
            mainAxisSpacing: 12,
            childAspectRatio: isMobile ? 1.18 : 1.28,
          ),
          itemCount: cards.length,
          itemBuilder: (context, idx) => _buildKpiCard(context, cards[idx]),
        ),
      ],
    );
  }

  Widget _buildKpiCard(BuildContext context, _DryKpiSpec spec) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return HoverGlowCard(
      glowColor: spec.color,
      child: Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: isDark ? const Color(0xFF1E293B) : Colors.white,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: spec.color.withValues(alpha: 0.25)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    spec.title,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: isDark ? Colors.white70 : Colors.blueGrey[700],
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Container(
                  padding: const EdgeInsets.all(6),
                  decoration: BoxDecoration(
                    color: spec.color.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Icon(spec.icon, color: spec.color, size: 18),
                ),
              ],
            ),
            Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  spec.value,
                  style: TextStyle(
                    fontSize: 24,
                    fontWeight: FontWeight.bold,
                    color: isDark ? Colors.white : const Color(0xFF0F172A),
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  spec.unit,
                  style: TextStyle(fontSize: 11, color: Colors.grey[500]),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                const SizedBox(height: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: spec.color.withValues(alpha: 0.1),
                    borderRadius: BorderRadius.circular(4),
                  ),
                  child: Text(
                    spec.nodeId,
                    style: TextStyle(
                      fontSize: 10,
                      fontFamily: 'monospace',
                      fontWeight: FontWeight.w600,
                      color: spec.color,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// Industrial Line Balance & Packaging Progress panel comparing Picking vs Packaging & Wet vs Dry.
  Widget _buildPackagingAnalyticsPanel(BuildContext context, DryAreaData dry, ProductionStats? wetStats) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final pickProgress = dry.totalPackagingBlocks > 0
        ? (dry.totalPickingBlocks / dry.totalPackagingBlocks).clamp(0.0, 1.0)
        : 0.0;
    final wetBlocksToday = wetStats?.actualCount ?? 0;

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1E293B) : Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: isDark ? Colors.white12 : Colors.blueGrey.withValues(alpha: 0.15)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Row(
            children: [
              Icon(Icons.speed_rounded, size: 18, color: Color(0xFF059669)),
              SizedBox(width: 8),
              Text(
                'Packaging Progress & Line Balance',
                style: TextStyle(fontSize: 15, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'Picking vs Packaging Target (${_fmt(dry.totalPickingBlocks)} / ${_fmt(dry.totalPackagingBlocks)} blocks)',
                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: isDark ? Colors.white70 : Colors.blueGrey[800]),
              ),
              Text(
                '${(pickProgress * 100).toStringAsFixed(1)}%',
                style: const TextStyle(fontSize: 13, fontWeight: FontWeight.bold, color: Color(0xFF059669)),
              ),
            ],
          ),
          const SizedBox(height: 8),
          ClipRRect(
            borderRadius: BorderRadius.circular(8),
            child: LinearProgressIndicator(
              value: pickProgress,
              minHeight: 12,
              backgroundColor: isDark ? Colors.white12 : Colors.grey[200],
              valueColor: const AlwaysStoppedAnimation<Color>(Color(0xFF059669)),
            ),
          ),
          const SizedBox(height: 16),
          Wrap(
            spacing: 12,
            runSpacing: 10,
            children: [
              _buildMetricPill(context, 'Grabber Picks', '${_fmt(dry.grabberPicks)} picks', Colors.amber[800]!),
              _buildMetricPill(context, 'Blocks / Pack', '${_fmt(dry.blocksPerPack)} blocks', const Color(0xFF0E7490)),
              _buildMetricPill(context, 'Blocks / Pallet', dry.blocksPerPallet.toStringAsFixed(1), const Color(0xFF0284C7)),
              _buildMetricPill(context, 'Remaining to Pack', '${_fmt(dry.pendingBlocks)} blocks', Colors.deepOrange),
              _buildMetricPill(context, 'Wet Area Today', '${_fmt(wetBlocksToday)} blocks', Colors.indigo),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildMetricPill(BuildContext context, String label, String value, Color color) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: isDark ? 0.16 : 0.08),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: color.withValues(alpha: 0.3)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(label, style: TextStyle(fontSize: 10.5, color: isDark ? Colors.white60 : Colors.blueGrey[600])),
          const SizedBox(height: 2),
          Text(value, style: TextStyle(fontSize: 14, fontWeight: FontWeight.bold, color: color)),
        ],
      ),
    );
  }

  /// Daily Dry Area History bar chart persisted in dry_area_history.
  Widget _buildDryAreaDailyChart(BuildContext context, CompanyProvider provider, DryAreaData liveDry) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final report = provider.dryAreaReportData;
    List<DryAreaDailyRecord> days = [];

    if (report != null && report.dailyRecords.isNotEmpty) {
      days = report.dailyRecords.reversed.take(10).toList().reversed.toList();
    }

    final today = DateTime.now();
    final todayDate = DateTime(today.year, today.month, today.day);
    final hasToday = days.any((d) =>
        d.date.year == todayDate.year && d.date.month == todayDate.month && d.date.day == todayDate.day);

    if (!hasToday) {
      days.add(DryAreaDailyRecord(
        date: todayDate,
        blocksPerGrabber: liveDry.blocksPerGrabber,
        palletsPicked: liveDry.palletsPicked,
        totalPackagingBlocks: liveDry.totalPackagingBlocks,
        totalPackagingCount: liveDry.totalPackagingCount,
        totalPickingBlocks: liveDry.totalPickingBlocks,
        grabberPicks: liveDry.grabberPicks,
        hourlyBreakdown: const {},
      ));
    }

    final maxBlocks = days.fold<int>(0, (m, d) {
      final v = d.totalPackagingBlocks > d.totalPickingBlocks ? d.totalPackagingBlocks : d.totalPickingBlocks;
      return v > m ? v : m;
    });
    final chartMax = maxBlocks > 0 ? maxBlocks * 1.2 : 100.0;

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1E293B) : Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: isDark ? Colors.white12 : Colors.blueGrey.withValues(alpha: 0.15)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.bar_chart_rounded, size: 19, color: Color(0xFF0E7490)),
              const SizedBox(width: 8),
              const Text(
                'Dry Area Daily Packaging History',
                style: TextStyle(fontSize: 15, fontWeight: FontWeight.bold),
              ),
              const Spacer(),
              Text(
                'Blocks & Packs / Day',
                style: TextStyle(fontSize: 11, color: Colors.grey[500]),
              ),
            ],
          ),
          const SizedBox(height: 16),
          SizedBox(
            height: 210,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: days.map((day) {
                final isToday = day.date.year == todayDate.year &&
                    day.date.month == todayDate.month &&
                    day.date.day == todayDate.day;
                final primaryVal = day.totalPackagingBlocks > 0
                    ? day.totalPackagingBlocks
                    : day.totalPickingBlocks;
                final pct = (primaryVal / chartMax).clamp(0.0, 1.0);

                return Expanded(
                  child: Tooltip(
                    message: '${DateFormat('dd MMM yyyy').format(day.date)}\n'
                        'Packaging Blocks: ${_fmt(day.totalPackagingBlocks)}\n'
                        'Picking Blocks: ${_fmt(day.totalPickingBlocks)}\n'
                        'Packs: ${_fmt(day.totalPackagingCount)}\n'
                        'Pallets Picked: ${_fmt(day.palletsPicked)}',
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        Text(
                          'P:${day.totalPackagingCount}',
                          style: TextStyle(
                            fontSize: 9.5,
                            fontWeight: FontWeight.w600,
                            color: isToday ? const Color(0xFF059669) : Colors.blueGrey,
                          ),
                        ),
                        Text(
                          'B:${_fmt(primaryVal)}',
                          style: TextStyle(
                            fontSize: 10,
                            fontWeight: isToday ? FontWeight.bold : FontWeight.normal,
                            color: isToday ? const Color(0xFF0E7490) : Colors.blueGrey[700],
                          ),
                        ),
                        const SizedBox(height: 4),
                        Container(
                          margin: const EdgeInsets.symmetric(horizontal: 5),
                          height: (145 * pct).clamp(4.0, 145.0).toDouble(),
                          decoration: BoxDecoration(
                            gradient: LinearGradient(
                              begin: Alignment.topCenter,
                              end: Alignment.bottomCenter,
                              colors: isToday
                                  ? [const Color(0xFF10B981), const Color(0xFF047857)]
                                  : [const Color(0xFF38BDF8), const Color(0xFF0284C7)],
                            ),
                            borderRadius: const BorderRadius.vertical(top: Radius.circular(6)),
                          ),
                        ),
                        const SizedBox(height: 6),
                        Text(
                          isToday ? 'Today' : '${day.date.day}/${day.date.month}',
                          style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: isToday ? FontWeight.bold : FontWeight.normal,
                            color: isToday ? const Color(0xFF059669) : Colors.grey[600],
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              }).toList(),
            ),
          ),
        ],
      ),
    );
  }

  /// Industrial OPC-UA Node Telemetry Table for all 5 Dry Area S7-1500 tags.
  Widget _buildOpcTelemetryTable(BuildContext context, DryAreaData dry) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final rows = [
      ('ns=4;i=791', 'NO OF BLOCK PER GRABBER PICKING', 'Int16', '${_fmt(dry.blocksPerGrabber)} blocks'),
      ('ns=4;i=805', 'NO OF PALLET PICKUPED', 'Int16', '${_fmt(dry.palletsPicked)} pallets'),
      ('ns=4;i=792', 'TOTAL GRABBER PICKING BLOCKS COUNT AS OF NOW', 'Int16', '${_fmt(dry.totalPickingBlocks)} blocks'),
      ('ns=4;i=794', 'TOTAL GRABBER PACKAGING BLOCK COUNT', 'Int16', '${_fmt(dry.totalPackagingBlocks)} blocks'),
      ('ns=4;i=793', 'TOTAL GRABBER PACKAGING COUNT', 'Int16', '${_fmt(dry.totalPackagingCount)} packs'),
    ];

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: isDark ? const Color(0xFF1E293B) : Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: isDark ? Colors.white12 : Colors.blueGrey.withValues(alpha: 0.15)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Row(
            children: [
              Icon(Icons.memory_rounded, size: 18, color: Color(0xFF0E7490)),
              SizedBox(width: 8),
              Text(
                'Dry Area PLC OPC-UA Nodes (SIMATIC S7-1500)',
                style: TextStyle(fontSize: 15, fontWeight: FontWeight.bold),
              ),
            ],
          ),
          const SizedBox(height: 12),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              headingRowColor: WidgetStateProperty.all(
                isDark ? Colors.white.withValues(alpha: 0.06) : const Color(0xFFF1F5F9),
              ),
              columns: const [
                DataColumn(label: Text('Node ID', style: TextStyle(fontWeight: FontWeight.bold))),
                DataColumn(label: Text('PLC Tag Name', style: TextStyle(fontWeight: FontWeight.bold))),
                DataColumn(label: Text('Type', style: TextStyle(fontWeight: FontWeight.bold))),
                DataColumn(label: Text('Persisted Value', style: TextStyle(fontWeight: FontWeight.bold))),
              ],
              rows: rows.map((r) {
                return DataRow(cells: [
                  DataCell(Text(r.$1, style: const TextStyle(fontFamily: 'monospace', fontWeight: FontWeight.w600, color: Color(0xFF0E7490)))),
                  DataCell(Text(r.$2, style: const TextStyle(fontSize: 12.5))),
                  DataCell(Text(r.$3, style: TextStyle(fontSize: 12, color: Colors.grey[600]))),
                  DataCell(Text(r.$4, style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 13))),
                ]);
              }).toList(),
            ),
          ),
        ],
      ),
    );
  }

  static String _fmt(int n) => NumberFormat('#,##0').format(n);
}

class _StageInfo {
  final String step;
  final String title;
  final String metric;
  final String subtitle;
  final IconData icon;
  final Color color;
  const _StageInfo({
    required this.step,
    required this.title,
    required this.metric,
    required this.subtitle,
    required this.icon,
    required this.color,
  });
}

class _DryKpiSpec {
  final String title;
  final String value;
  final String unit;
  final String nodeId;
  final IconData icon;
  final Color color;
  const _DryKpiSpec({
    required this.title,
    required this.value,
    required this.unit,
    required this.nodeId,
    required this.icon,
    required this.color,
  });
}
