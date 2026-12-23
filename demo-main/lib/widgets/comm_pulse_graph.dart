import 'package:flutter/material.dart';
import 'package:intl/intl.dart' hide TextDirection;
import '../models/models.dart';

/// Industrial animated blinking LED indicator (Green when bit = 1 / ON, Red when bit = 0 / OFF).
/// Pure visual telemetry indicator — no toggle switch.
class BlinkingPulseLed extends StatefulWidget {
  final bool isOn;
  final double size;

  const BlinkingPulseLed({
    super.key,
    required this.isOn,
    this.size = 14,
  });

  @override
  State<BlinkingPulseLed> createState() => _BlinkingPulseLedState();
}

class _BlinkingPulseLedState extends State<BlinkingPulseLed>
    with SingleTickerProviderStateMixin {
  late AnimationController _controller;

  @override
  void initState() {
    super.initState();
    _controller = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 550),
    )..repeat(reverse: true);
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final activeColor = widget.isOn ? const Color(0xFF22C55E) : const Color(0xFFEF4444);

    return AnimatedBuilder(
      animation: _controller,
      builder: (context, _) {
        final v = _controller.value;
        final opacity = 0.35 + (0.65 * v);
        final spread = 2.0 + (6.0 * v);

        return Container(
          width: widget.size,
          height: widget.size,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: activeColor.withValues(alpha: opacity),
            border: Border.all(color: Colors.white.withValues(alpha: 0.8), width: 1.5),
            boxShadow: [
              BoxShadow(
                color: activeColor.withValues(alpha: 0.75 * v),
                blurRadius: spread * 2,
                spreadRadius: spread * 0.5,
              ),
            ],
          ),
        );
      },
    );
  }
}

/// Industrial X-Y Square-Wave Pulse Graph Card for OPC-UA Heartbeat Bit (ns=4;i=723: 2s ON / 60s OFF).
/// X-Axis = Live Time (HH:MM:SS) | Y-Axis = Digital Bit State (0 = OFF / Red, 1 = ON / Green).
class CommPulseGraphCard extends StatelessWidget {
  final CommPulseData pulse;
  final bool darkSurface;

  const CommPulseGraphCard({
    super.key,
    required this.pulse,
    this.darkSurface = false,
  });

  @override
  Widget build(BuildContext context) {
    final isDark = darkSurface || Theme.of(context).brightness == Brightness.dark;
    final isOn = pulse.bitValue;
    final statusColor = isOn ? const Color(0xFF22C55E) : const Color(0xFFEF4444);
    final bgColor = darkSurface
        ? Colors.white.withValues(alpha: 0.08)
        : (isDark ? const Color(0xFF1E293B) : Colors.white);
    final titleColor = darkSurface ? Colors.white : (isDark ? Colors.white : const Color(0xFF0F172A));
    final subColor = darkSurface ? Colors.white70 : (isDark ? Colors.white60 : Colors.blueGrey[600]!);

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: bgColor,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: statusColor.withValues(alpha: 0.45), width: 1.3),
        boxShadow: [
          BoxShadow(
            color: statusColor.withValues(alpha: darkSurface ? 0.14 : 0.08),
            blurRadius: 12,
            offset: const Offset(0, 3),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Header with Blinking Green/Red LED + Status Badges (NO toggle button)
          Wrap(
            spacing: 10,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            alignment: WrapAlignment.spaceBetween,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  BlinkingPulseLed(isOn: isOn, size: 16),
                  const SizedBox(width: 10),
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Network Communication Pulse (${pulse.nodeId})',
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.bold,
                          color: titleColor,
                        ),
                      ),
                      Text(
                        'Heartbeat Schedule: ${pulse.onDurationSec}s ON (Green) / ${pulse.offDurationSec}s OFF (Red) • Live X-Y Digital Waveform',
                        style: TextStyle(fontSize: 11.5, color: subColor),
                      ),
                    ],
                  ),
                ],
              ),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  _badge(
                    label: !pulse.plcConnected
                        ? 'NO PLC LINK (0)'
                        : (isOn ? 'BIT = 1 (ON • 2s)' : 'BIT = 0 (OFF • 60s)'),
                    color: statusColor,
                    filled: true,
                  ),
                  _badge(
                    label: !pulse.plcConnected
                        ? 'WAITING FOR PLC'
                        : (pulse.autoPulse
                            ? (isOn
                                ? 'PULSING NOW'
                                : 'Next ON: ${pulse.nextPulseInSec ?? 0}s')
                            : 'PULSE PAUSED'),
                    color: !pulse.plcConnected
                        ? Colors.redAccent
                        : (pulse.autoPulse ? const Color(0xFF38BDF8) : Colors.amber),
                    filled: false,
                  ),
                  _badge(
                    label: pulse.plcConnected ? 'PLC SYNCED' : 'PLC OFFLINE',
                    color: pulse.plcConnected ? const Color(0xFF10B981) : Colors.redAccent,
                    filled: !pulse.plcConnected,
                  ),
                ],
              ),
            ],
          ),
          const SizedBox(height: 14),

          // Live X-Y Square-Wave Digital Graph
          Container(
            height: 185,
            width: double.infinity,
            padding: const EdgeInsets.fromLTRB(8, 10, 12, 6),
            decoration: BoxDecoration(
              color: isDark ? const Color(0xFF0B1220) : const Color(0xFFF8FAFC),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(
                color: isDark ? Colors.white12 : Colors.blueGrey.withValues(alpha: 0.18),
              ),
            ),
            child: CustomPaint(
              painter: _PulseXYPainter(
                points: pulse.history,
                currentBit: isOn,
                isDark: isDark,
              ),
              size: Size.infinite,
            ),
          ),

          const SizedBox(height: 10),

          // Legend & Timestamps Footer
          Wrap(
            spacing: 16,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _legendDot(const Color(0xFF22C55E), '1 = TRUE (2s ON Pulse)', subColor),
              _legendDot(const Color(0xFFEF4444), '0 = FALSE (60s OFF)', subColor),
              if (pulse.lastPulseOnAt != null)
                Text(
                  'Last ON: ${DateFormat('HH:mm:ss').format(pulse.lastPulseOnAt!.toLocal())}',
                  style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: subColor),
                ),
              if (pulse.lastPulseOffAt != null)
                Text(
                  'Last OFF: ${DateFormat('HH:mm:ss').format(pulse.lastPulseOffAt!.toLocal())}',
                  style: TextStyle(fontSize: 11, fontFamily: 'monospace', color: subColor),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _badge({required String label, required Color color, required bool filled}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: filled ? color : color.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withValues(alpha: filled ? 1.0 : 0.55)),
      ),
      child: Text(
        label,
        style: TextStyle(
          color: filled ? Colors.white : color,
          fontSize: 11,
          fontWeight: FontWeight.bold,
          letterSpacing: 0.3,
        ),
      ),
    );
  }

  Widget _legendDot(Color color, String text, Color textColor) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 9,
          height: 9,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(text, style: TextStyle(fontSize: 11, color: textColor, fontWeight: FontWeight.w500)),
      ],
    );
  }
}

class _PulseXYPainter extends CustomPainter {
  final List<CommPulsePoint> points;
  final bool currentBit;
  final bool isDark;

  _PulseXYPainter({
    required this.points,
    required this.currentBit,
    required this.isDark,
  });

  @override
  void paint(Canvas canvas, Size size) {
    const double leftPad = 56;
    const double rightPad = 14;
    const double topPad = 16;
    const double bottomPad = 32;

    final chartW = (size.width - leftPad - rightPad).clamp(10.0, size.width);
    final chartH = (size.height - topPad - bottomPad).clamp(10.0, size.height);

    final yHigh = topPad + 8;
    final yLow = topPad + chartH - 6;
    final yMid = (yHigh + yLow) / 2;

    final axisColor = isDark ? Colors.white24 : Colors.blueGrey.shade300;
    final gridColor = isDark ? Colors.white10 : Colors.blueGrey.shade100;
    final labelColor = isDark ? Colors.white60 : Colors.blueGrey.shade700;

    // 1. Axes & Horizontal Grid Lines
    final gridPaint = Paint()
      ..color = gridColor
      ..strokeWidth = 1;
    final axisPaint = Paint()
      ..color = axisColor
      ..strokeWidth = 1.3;

    canvas.drawLine(Offset(leftPad, yHigh), Offset(leftPad + chartW, yHigh), gridPaint);
    canvas.drawLine(Offset(leftPad, yMid), Offset(leftPad + chartW, yMid), gridPaint);
    canvas.drawLine(Offset(leftPad, yLow), Offset(leftPad + chartW, yLow), axisPaint);
    canvas.drawLine(Offset(leftPad, topPad), Offset(leftPad, yLow), axisPaint);

    // Y-Axis Labels
    _drawText(canvas, '1 (ON)', Offset(4, yHigh - 7), const Color(0xFF22C55E), 10.5, bold: true);
    _drawText(canvas, '0 (OFF)', Offset(4, yLow - 7), const Color(0xFFEF4444), 10.5, bold: true);
    _drawText(canvas, 'Y: Bit', Offset(4, yMid - 6), labelColor, 9.5);

    // 2. Determine X-Axis Time Window (last 3 minutes scrolling live)
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    const int windowMs = 3 * 60 * 1000; // 3 minutes = shows ~3 full 62s pulse cycles clearly
    final minT = nowMs - windowMs;
    final maxT = nowMs;

    // Vertical time grid lines + X-Axis clock ticks
    const int tickCount = 4;
    final fmt = DateFormat('HH:mm:ss');
    for (int i = 0; i <= tickCount; i++) {
      final frac = i / tickCount;
      final x = leftPad + chartW * frac;
      if (i > 0) {
        canvas.drawLine(Offset(x, topPad), Offset(x, yLow), gridPaint);
      }
      final tickMs = minT + (windowMs * frac).round();
      final tickLabel = fmt.format(DateTime.fromMillisecondsSinceEpoch(tickMs));
      _drawText(
        canvas,
        tickLabel,
        Offset((x - 22).clamp(leftPad - 8, size.width - 52), yLow + 6),
        labelColor,
        9.5,
      );
    }
    _drawText(
      canvas,
      'X: Time (Last 3 min)',
      Offset(leftPad + chartW / 2 - 42, size.height - 13),
      labelColor,
      9.5,
    );

    // 3. Build Normalized Step-Wave Points inside window
    final List<CommPulsePoint> visible = points.where((p) => p.timestampMs >= minT).toList();
    if (visible.isEmpty) {
      visible.add(CommPulsePoint(timestampMs: minT, value: currentBit ? 1 : 0));
      visible.add(CommPulsePoint(timestampMs: maxT, value: currentBit ? 1 : 0));
    } else {
      // Extend rightmost point to current time so trace stays live at right edge
      if (visible.last.timestampMs < maxT) {
        visible.add(CommPulsePoint(timestampMs: maxT, value: currentBit ? 1 : 0));
      }
    }

    double xOf(int ts) => leftPad + ((ts - minT) / windowMs).clamp(0.0, 1.0) * chartW;
    double yOf(int v) => v == 1 ? yHigh : yLow;

    final onLinePaint = Paint()
      ..color = const Color(0xFF22C55E)
      ..strokeWidth = 2.6
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;

    final offLinePaint = Paint()
      ..color = const Color(0xFFEF4444)
      ..strokeWidth = 2.2
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round;

    final onFillPaint = Paint()
      ..color = const Color(0xFF22C55E).withValues(alpha: 0.24)
      ..style = PaintingStyle.fill;

    // 4. Draw Digital Square-Wave Segments (Green for ON=1 spikes + shaded pulse area, Red for OFF=0)
    for (int i = 0; i < visible.length - 1; i++) {
      final p1 = visible[i];
      final p2 = visible[i + 1];
      final x1 = xOf(p1.timestampMs);
      final x2 = xOf(p2.timestampMs);
      final y1 = yOf(p1.value);
      final y2 = yOf(p2.value);

      // Horizontal hold at p1.value
      if (p1.value == 1) {
        // Ensure even a 2-second spike has minimum 4px visual width so it pops clearly!
        final drawX2 = (x2 - x1) < 4.0 ? (x1 + 4.0).clamp(leftPad, leftPad + chartW) : x2;
        canvas.drawRect(Rect.fromLTRB(x1, yHigh, drawX2, yLow), onFillPaint);
        canvas.drawLine(Offset(x1, yHigh), Offset(drawX2, yHigh), onLinePaint);
      } else {
        canvas.drawLine(Offset(x1, yLow), Offset(x2, yLow), offLinePaint);
      }

      // Vertical transition edge
      if (p1.value != p2.value) {
        canvas.drawLine(
          Offset(x2, y1),
          Offset(x2, y2),
          p2.value == 1 ? onLinePaint : offLinePaint,
        );
      }
    }

    // 5. Glowing Current Tip Marker at rightmost X
    final tipX = xOf(visible.last.timestampMs);
    final tipY = yOf(currentBit ? 1 : 0);
    final tipColor = currentBit ? const Color(0xFF22C55E) : const Color(0xFFEF4444);
    canvas.drawCircle(Offset(tipX, tipY), 7.5, Paint()..color = tipColor.withValues(alpha: 0.3));
    canvas.drawCircle(Offset(tipX, tipY), 4.2, Paint()..color = tipColor);
    canvas.drawCircle(
      Offset(tipX, tipY),
      4.2,
      Paint()
        ..color = Colors.white
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.2,
    );
  }

  void _drawText(Canvas canvas, String text, Offset offset, Color color, double size, {bool bold = false}) {
    final tp = TextPainter(
      text: TextSpan(
        text: text,
        style: TextStyle(
          color: color,
          fontSize: size,
          fontWeight: bold ? FontWeight.bold : FontWeight.w500,
          fontFamily: 'monospace',
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    tp.paint(canvas, offset);
  }

  @override
  bool shouldRepaint(covariant _PulseXYPainter oldDelegate) => true;
}
