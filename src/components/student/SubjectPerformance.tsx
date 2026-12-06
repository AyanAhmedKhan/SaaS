import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { BarChart3, TrendingUp, TrendingDown, Minus } from "lucide-react";

interface ExamEntry {
  subject_name?: string;
  marks_obtained?: number;
  max_marks?: number;
  exam_name?: string;
}

interface SubjectPerformanceProps {
  exams: ExamEntry[];
}

function TrendIcon({ trend }: { trend: "up" | "down" | "neutral" }) {
  if (trend === "up") return <TrendingUp className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-green-600" />;
  if (trend === "down") return <TrendingDown className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-destructive" />;
  return <Minus className="h-3.5 w-3.5 sm:h-4 sm:w-4 text-muted-foreground" />;
}

export function SubjectPerformance({ exams }: SubjectPerformanceProps) {
  // exams arrive newest first. Exams can have different maximum marks, so the trend
  // compares percentages, never raw marks.
  const subjects = useMemo(() => {
    const map = new Map<string, { marks: number; max: number; pct: number }[]>();
    for (const e of exams) {
      if (!e.subject_name || e.marks_obtained == null) continue;
      const max = Number(e.max_marks) || 100;
      const marks = Number(e.marks_obtained);
      if (!map.has(e.subject_name)) map.set(e.subject_name, []);
      map.get(e.subject_name)!.push({ marks, max, pct: (marks / max) * 100 });
    }
    return Array.from(map.entries()).map(([name, results]) => {
      const latest = results[0];
      const prevPct = results.length > 1 ? results[1].pct : latest.pct;
      const diff = latest.pct - prevPct;
      const trend: "up" | "down" | "neutral" = diff > 0.5 ? "up" : diff < -0.5 ? "down" : "neutral";
      return { name, latest: latest.marks, max: latest.max, pct: Math.round(latest.pct), trend };
    });
  }, [exams]);

  return (
    <Card className="shadow-card border-border/40">
      <CardHeader className="pb-2 sm:pb-3 px-3 sm:px-6 pt-3 sm:pt-6">
        <CardTitle className="text-sm sm:text-lg font-semibold flex items-center gap-2">
          <BarChart3 className="h-4 w-4 sm:h-5 sm:w-5 text-primary" />
          Subject Performance
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 sm:space-y-4 px-3 sm:px-6 pb-3 sm:pb-6">
        {subjects.length === 0 ? (
          <p className="text-xs sm:text-sm text-muted-foreground text-center py-4">No exam results yet.</p>
        ) : (
          subjects.map((item) => {
            const pct = item.pct;
            return (
              <div key={item.name} className="space-y-1 sm:space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
                    <span className="font-medium text-foreground text-xs sm:text-sm truncate">{item.name}</span>
                    <TrendIcon trend={item.trend} />
                  </div>
                  <span className="text-xs sm:text-sm font-semibold text-foreground shrink-0 ml-2">
                    {item.latest}/{item.max} <span className="text-muted-foreground font-normal">({pct}%)</span>
                  </span>
                </div>
                <Progress value={pct} className="h-1.5 sm:h-2" />
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}
