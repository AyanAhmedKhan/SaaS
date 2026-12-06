import { useState, useEffect, useCallback, useMemo } from "react";
import {
  Plus, Search, AlertCircle, Loader2,
  CheckCircle2, XCircle, Clock, IndianRupee, Receipt,
  ArrowRight, Wallet, TrendingUp, CreditCard, Calendar,
  FileText, ShieldCheck, Edit3, Trash2, Building2, Users, Lock, Phone
} from "lucide-react";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  getFeePayments, getClasses, getStudents, getFeeStructures, getFeeSummary, getStudentFees, getFeeDefaulters,
  recordFeePayment, updateFeePayment, deleteFeePayment,
  createFeeStructure, updateFeeStructure, deleteFeeStructure,
} from "@/lib/api";
import type { FeeLedgerPayment, StudentFeeBreakdown, StudentFeeSummary, FeeDefaulter, FeePaymentInput } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import type { Class as ClassType, Student, FeeStructure, Institute, Pagination } from "@/types";
import { cn } from "@/lib/utils";
import { InstituteSelector } from "@/components/InstituteSelector";

/** Today's date (YYYY-MM-DD) in India. */
const istToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** Money is stored as floating point: round to paise before showing or sending it. */
const round2 = (n: number | string | null | undefined) => Math.round((Number(n) || 0) * 100) / 100;

const PAGE_SIZE = 50;

const formatCurrency = (amount: number | string | undefined | null) => {
  if (amount === undefined || amount === null || amount === "") return "₹0";
  return new Intl.NumberFormat("en-IN", {
    style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2,
  }).format(round2(amount));
};

/** Formats a 'YYYY-MM-DD' (or ISO) date without shifting the day across timezones. */
const formatDate = (value?: string | null, month: "short" | "long" = "short") => {
  if (!value) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-IN", { day: "numeric", month, year: "numeric" });
};

const classLabel = (name?: string | null, section?: string | null) =>
  name ? `${name}${section ? ` ${section}` : ""}` : "—";

const FREQUENCY_LABEL: Record<string, string> = {
  one_time: "One-time", monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly",
};
const PER_PERIOD: Record<string, string> = {
  monthly: "/ month", quarterly: "/ quarter", half_yearly: "/ half-year", yearly: "/ year",
};
const isRecurring = (frequency?: string | null) => !!frequency && frequency !== "one_time";

// API response type helpers
interface FeeStructuresResponse {
  structures: FeeStructure[];
}

type StudentWithClass = Student & { class_section?: string };

interface StudentAccount {
  student: StudentWithClass;
  breakdown: StudentFeeBreakdown[];
  payments: FeeLedgerPayment[];
  summary: StudentFeeSummary;
}

interface FeeStructurePayload {
  name: string;
  fee_type: FeeType;
  amount: number;
  class_id: string | null;
  frequency: FeeFrequency;
  due_date: string | null;
  installments_allowed: boolean;
  description: string;
  institute_id?: string;
}

type PaymentMethod = 'cash' | 'cheque' | 'bank_transfer' | 'upi' | 'other';
type FeeFrequency = 'one_time' | 'monthly' | 'quarterly' | 'half_yearly' | 'yearly';
type FeeType = 'tuition' | 'exam' | 'lab' | 'library' | 'transport' | 'hostel' | 'admission' | 'other';

interface PaymentFormData {
  class_id: string;
  student_id: string;
  fee_structure_id: string;
  paid_amount: string;
  payment_method: PaymentMethod;
  receipt_number: string;
  remarks: string;
  paid_date: string;
}

interface StructureFormData {
  name: string;
  fee_type: FeeType;
  class_id: string;
  amount: string;
  frequency: string;
  due_date: string;
  installments_allowed: boolean;
  description: string;
}

const emptyPaymentForm = (): PaymentFormData => ({
  class_id: "", student_id: "", fee_structure_id: "",
  paid_amount: "", payment_method: "cash", receipt_number: "",
  remarks: "", paid_date: istToday(),
});

export default function Fees() {
  const { isRole } = useAuth();
  const [activeTab, setActiveTab] = useState("payments");

  const isSuperAdmin = isRole('super_admin');
  const isStudent = isRole('student');
  const isParent = isRole('parent');
  // Accounts staff can record and edit; deleting fee records stays with the admin
  const canRecord = isRole('super_admin', 'institute_admin', 'accountant');
  const canDelete = isRole('super_admin', 'institute_admin');
  const isStudentView = isStudent || isParent;

  const [selectedInstituteId, setSelectedInstituteId] = useState<string | null>(() => {
    if (isSuperAdmin) {
      return localStorage.getItem('super_admin_selected_institute');
    }
    return null;
  });

  const handleInstituteSelect = (instituteId: string | null, _institute: Institute | null) => {
    setSelectedInstituteId(instituteId);
    if (instituteId) {
      localStorage.setItem('super_admin_selected_institute', instituteId);
    } else {
      localStorage.removeItem('super_admin_selected_institute');
    }
  };

  const noInstitute = isSuperAdmin && !selectedInstituteId;
  /** Super admin works on the selected institute: sent as institute_id (query or body). Empty for everyone else. */
  const instituteId = isSuperAdmin && selectedInstituteId ? selectedInstituteId : undefined;
  const instParams = useMemo<Record<string, string>>(
    () => (instituteId ? { institute_id: instituteId } : {}),
    [instituteId]
  );

  // Ledger States
  const [fees, setFees] = useState<FeeLedgerPayment[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [classes, setClasses] = useState<ClassType[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [classFilter, setClassFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [selectedFee, setSelectedFee] = useState<FeeLedgerPayment | null>(null);
  const [globalMetrics, setGlobalMetrics] = useState({ total: 0, paid: 0, pending: 0, defaulters: 0 });

  // Student / Parent States
  const [studentAccounts, setStudentAccounts] = useState<StudentAccount[]>([]);
  const [studentLoading, setStudentLoading] = useState(true);
  const [studentError, setStudentError] = useState<string | null>(null);

  // Defaulters States
  const [defaulters, setDefaulters] = useState<FeeDefaulter[]>([]);
  const [defaultersLoading, setDefaultersLoading] = useState(false);
  const [defaultersError, setDefaultersError] = useState<string | null>(null);
  const [defaulterClass, setDefaulterClass] = useState("all");

  // Fee Structures States
  const [structures, setStructures] = useState<FeeStructure[]>([]);
  const [structuresLoading, setStructuresLoading] = useState(true);
  const [structuresError, setStructuresError] = useState<string | null>(null);
  const [isStructureModalOpen, setIsStructureModalOpen] = useState(false);
  const [editingStructure, setEditingStructure] = useState<FeeStructure | null>(null);
  const [structFormData, setStructFormData] = useState<StructureFormData>({
    name: "",
    fee_type: "tuition",
    class_id: "",
    amount: "",
    frequency: "one_time",
    due_date: istToday(),
    installments_allowed: false,
    description: ""
  });

  // Form States
  const [isSubmitModalOpen, setIsSubmitModalOpen] = useState(false);
  const [editingFeePayment, setEditingFeePayment] = useState<FeeLedgerPayment | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [formStudents, setFormStudents] = useState<Student[]>([]);
  const [formStructures, setFormStructures] = useState<StudentFeeBreakdown[]>([]);
  const [studentFeesLoading, setStudentFeesLoading] = useState(false);
  const [formData, setFormData] = useState<PaymentFormData>(emptyPaymentForm);

  // Student / parent totals: what is due so far on this year's fees and what was paid towards it
  const studentTotals = useMemo(() => {
    let paid = 0, pending = 0, due = 0, cleared = 0, rows = 0;
    for (const acc of studentAccounts) {
      for (const f of acc.breakdown) {
        rows += 1;
        paid += Number(f.total_paid) || 0;
        pending += Number(f.pending_amount) || 0;
        due += Number(f.amount_due) || 0;
        cleared += Math.min(Number(f.total_paid) || 0, Number(f.amount_due) || 0);
      }
    }
    const pct = due > 0 ? Math.min(100, Math.round((cleared / due) * 100)) : rows > 0 ? 100 : 0;
    return { paid: round2(paid), pending: round2(pending), due: round2(due), cleared: round2(cleared), pct };
  }, [studentAccounts]);

  const fetchClasses = useCallback(async () => {
    if (isStudentView || noInstitute) {
      setClasses([]);
      return;
    }
    try {
      const res = await getClasses(instParams);
      setClasses(res.data?.classes || []);
    } catch (err) {
      console.error("Failed to load classes", err);
    }
  }, [isStudentView, noInstitute, instParams]);

  const fetchLedgerPage = useCallback(async (page: number) => {
    const params: Record<string, string> = { ...instParams, page: String(page), limit: String(PAGE_SIZE) };
    if (classFilter !== "all") params.class_id = classFilter;
    if (statusFilter !== "all") params.status = statusFilter;
    if (searchQuery.trim()) params.search = searchQuery.trim();
    const res = await getFeePayments(params);
    return { payments: res.data?.payments || [], pagination: res.data?.pagination || null };
  }, [instParams, classFilter, statusFilter, searchQuery]);

  const fetchData = useCallback(async () => {
    if (isStudentView) return;
    if (noInstitute) {
      setFees([]);
      setPagination(null);
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(null);
      const first = await fetchLedgerPage(1);
      setFees(first.payments);
      setPagination(first.pagination);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load fee records");
    } finally {
      setLoading(false);
    }
  }, [isStudentView, noInstitute, fetchLedgerPage]);

  const loadMore = async () => {
    if (!pagination || pagination.page >= pagination.totalPages || loadingMore) return;
    try {
      setLoadingMore(true);
      const next = await fetchLedgerPage(pagination.page + 1);
      setFees(prev => {
        const seen = new Set(prev.map(p => p.id));
        return [...prev, ...next.payments.filter(p => !seen.has(p.id))];
      });
      setPagination(next.pagination);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load more payments");
    } finally {
      setLoadingMore(false);
    }
  };

  const fetchMetrics = useCallback(async () => {
    if (isStudentView || noInstitute) return;
    try {
      const [summaryRes, defRes] = await Promise.all([getFeeSummary(instParams), getFeeDefaulters(instParams)]);
      const rows = summaryRes.data?.feeSummary || [];
      const sum = (key: 'total_due' | 'total_collected' | 'total_pending') =>
        round2(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0));
      setGlobalMetrics({
        total: sum('total_due'),
        paid: sum('total_collected'),
        pending: sum('total_pending'),
        defaulters: defRes.data?.defaulters?.length || 0,
      });
    } catch (e) {
      console.error("Failed to load fee summary", e);
    }
  }, [isStudentView, noInstitute, instParams]);

  // Student / parent: one fee account per student linked to this login (a parent may have several children)
  const fetchStudentAccounts = useCallback(async () => {
    if (!isStudentView) return;
    try {
      setStudentLoading(true);
      setStudentError(null);
      const stuRes = await getStudents({ limit: "100" });
      const kids = (stuRes.data?.students || []) as StudentWithClass[];
      const accounts = await Promise.all(kids.map(async (student) => {
        const res = await getStudentFees(student.id);
        return {
          student,
          breakdown: res.data?.feeBreakdown || [],
          payments: res.data?.payments || [],
          summary: res.data?.summary || { totalDue: 0, totalPaid: 0, totalFee: 0, yearTotal: 0 },
        };
      }));
      setStudentAccounts(accounts);
    } catch (err) {
      setStudentError(err instanceof Error ? err.message : "Failed to load fee details");
    } finally {
      setStudentLoading(false);
    }
  }, [isStudentView]);

  const fetchStructures = useCallback(async () => {
    if (noInstitute) {
      setStructures([]);
      setStructuresLoading(false);
      return;
    }
    try {
      setStructuresLoading(true);
      setStructuresError(null);
      const res = await getFeeStructures(instParams);
      if (res.success && res.data) {
        setStructures((res.data as FeeStructuresResponse).structures || []);
      } else {
        setStructuresError(res.error?.message || "Failed to load fee structures");
      }
    } catch (err) {
      setStructuresError(err instanceof Error ? err.message : "Failed to load fee structures");
    } finally {
      setStructuresLoading(false);
    }
  }, [noInstitute, instParams]);

  const fetchDefaulters = useCallback(async () => {
    if (isStudentView || noInstitute) return;
    try {
      setDefaultersLoading(true);
      setDefaultersError(null);
      const params: Record<string, string> = { ...instParams };
      if (defaulterClass !== "all") params.class_id = defaulterClass;
      const res = await getFeeDefaulters(params);
      setDefaulters(res.data?.defaulters || []);
    } catch (err) {
      setDefaultersError(err instanceof Error ? err.message : "Failed to load defaulters");
    } finally {
      setDefaultersLoading(false);
    }
  }, [isStudentView, noInstitute, instParams, defaulterClass]);

  useEffect(() => { fetchClasses(); }, [fetchClasses]);
  useEffect(() => { fetchMetrics(); }, [fetchMetrics]);

  useEffect(() => {
    if (isStudentView) {
      fetchStudentAccounts();
      return;
    }
    if (activeTab === "payments") {
      const debounce = setTimeout(fetchData, 300);
      return () => clearTimeout(debounce);
    }
    if (activeTab === "structures") fetchStructures();
    if (activeTab === "defaulters") fetchDefaulters();
  }, [isStudentView, activeTab, fetchData, fetchStructures, fetchDefaulters, fetchStudentAccounts]);

  const loadFormStudents = async (classId: string) => {
    try {
      const stuRes = await getStudents({ ...instParams, class_id: classId, status: 'active', limit: '1000' });
      setFormStudents(stuRes.data?.students || []);
    } catch (err) {
      console.error(err);
    }
  };

  const handleClassChange = (val: string) => {
    setFormData(prev => ({ ...prev, class_id: val, student_id: "", fee_structure_id: "", paid_amount: "" }));
    setFormStudents([]);
    setFormStructures([]);
    loadFormStudents(val);
  };

  const handleStudentChange = async (val: string) => {
    setFormData(prev => ({ ...prev, student_id: val, fee_structure_id: "", paid_amount: "" }));
    setFormStructures([]);
    if (!val) return;
    try {
      setStudentFeesLoading(true);
      const res = await getStudentFees(val, instParams);
      setFormStructures(res.data?.feeBreakdown || []);
    } catch (e) {
      console.error(e);
      setFormError(e instanceof Error ? e.message : "Couldn't load this student's fees");
    } finally {
      setStudentFeesLoading(false);
    }
  };

  const handleStructureChange = (val: string) => {
    const st = formStructures.find(s => s.id === val);
    const pending = st ? round2(st.pending_amount) : 0;
    setFormData(prev => ({ ...prev, fee_structure_id: val, paid_amount: pending > 0 ? String(pending) : "" }));
  };

  const openCreateModal = () => {
    setFormData(emptyPaymentForm());
    setFormStudents([]);
    setFormStructures([]);
    setEditingFeePayment(null);
    setFormError("");
    setIsSubmitModalOpen(true);
  };

  // Student, class and fee are fixed on a saved payment; only amount, date, method, receipt and remarks change
  const openEditModal = (fee: FeeLedgerPayment) => {
    setEditingFeePayment(fee);
    setFormError("");
    setFormStudents([]);
    setFormStructures([]);
    setFormData({
      class_id: fee.class_id || "",
      student_id: fee.student_id,
      fee_structure_id: fee.fee_structure_id,
      paid_amount: fee.paid_amount != null ? String(round2(fee.paid_amount)) : "",
      payment_method: fee.payment_method || "cash",
      receipt_number: fee.receipt_number || "",
      remarks: fee.remarks || "",
      paid_date: fee.paid_date ? String(fee.paid_date).slice(0, 10) : istToday(),
    });
    setIsSubmitModalOpen(true);
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Are you sure you want to delete this payment record?")) return;
    try {
      await deleteFeePayment(id, instParams);
      fetchData();
      fetchMetrics();
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete");
    }
  };

  // Limits for the amount field: the most that can still be paid on this fee, and what the status will be
  const selectedStructure = formStructures.find(s => s.id === formData.fee_structure_id);
  let maxPayable: number | null = null;
  let duePreview: { due: number; paidBefore: number } | null = null;
  if (editingFeePayment) {
    const ep = editingFeePayment;
    const thisPayment = round2(ep.paid_amount);
    const others = round2((ep.fee_total_paid ?? thisPayment) - thisPayment);
    if (ep.fee_year_total != null) maxPayable = round2(Math.max(thisPayment, Number(ep.fee_year_total) - others));
    if (ep.fee_amount_due != null) duePreview = { due: Number(ep.fee_amount_due), paidBefore: others };
  } else if (selectedStructure) {
    maxPayable = round2(selectedStructure.max_payable);
    duePreview = { due: Number(selectedStructure.amount_due), paidBefore: Number(selectedStructure.total_paid) };
  }
  const enteredAmount = Number(formData.paid_amount);
  const statusPreview = duePreview && enteredAmount > 0
    ? (duePreview.paidBefore + enteredAmount >= duePreview.due - 0.005 ? "paid" : "partial")
    : null;

  const handleSaveFee = async () => {
    setFormError("");
    const amount = round2(enteredAmount);
    if (!editingFeePayment && (!formData.student_id || !formData.fee_structure_id)) {
      setFormError("Please choose the class, student and fee.");
      return;
    }
    if (!formData.paid_amount || !Number.isFinite(enteredAmount) || amount <= 0) {
      setFormError("Enter an amount more than zero.");
      return;
    }
    if (maxPayable !== null && amount > maxPayable + 0.005) {
      setFormError(maxPayable > 0
        ? `Amount can't be more than ${formatCurrency(maxPayable)}, the remaining balance for this fee.`
        : "This fee is already fully paid.");
      return;
    }
    if (formData.paid_date && formData.paid_date > istToday()) {
      setFormError("Payment date can't be in the future.");
      return;
    }
    try {
      setIsSaving(true);
      const payload: FeePaymentInput = {
        paid_amount: amount,
        payment_method: formData.payment_method,
        receipt_number: formData.receipt_number.trim(),
        remarks: formData.remarks,
        paid_date: formData.paid_date || undefined,
        institute_id: instituteId,
      };

      if (editingFeePayment) {
        await updateFeePayment(editingFeePayment.id, payload);
      } else {
        await recordFeePayment({ ...payload, student_id: formData.student_id, fee_structure_id: formData.fee_structure_id });
      }

      setIsSubmitModalOpen(false);
      fetchData();
      fetchMetrics();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save fee entry");
    } finally {
      setIsSaving(false);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "paid":
        return <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/25 border border-emerald-500/30 transition-colors shadow-sm"><CheckCircle2 className="h-3 w-3 mr-1.5" /> Paid</Badge>;
      case "pending":
        return <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-400 hover:bg-amber-500/25 border border-amber-500/30 transition-colors shadow-sm"><Clock className="h-3 w-3 mr-1.5" /> Pending</Badge>;
      case "overdue":
        return <Badge className="bg-red-500/15 text-red-700 dark:text-red-400 hover:bg-red-500/25 border border-red-500/30 transition-colors shadow-sm animate-pulse"><XCircle className="h-3 w-3 mr-1.5" /> Overdue</Badge>;
      case "partial":
        return <Badge className="bg-blue-500/15 text-blue-700 dark:text-blue-400 hover:bg-blue-500/25 border border-blue-500/30 transition-colors shadow-sm"><TrendingUp className="h-3 w-3 mr-1.5" /> Partial</Badge>;
      default:
        return <Badge variant="outline" className="shadow-sm">{status}</Badge>;
    }
  };

  const getStatusIconColor = (status: string) => {
    switch (status) {
      case "paid": return "text-emerald-500 bg-emerald-500/10";
      case "overdue": return "text-red-500 bg-red-500/10";
      case "pending": return "text-amber-500 bg-amber-500/10";
      case "partial": return "text-blue-500 bg-blue-500/10";
      default: return "text-gray-500 bg-gray-500/10";
    }
  };

  // ── Fee Structures Logic ──
  const openCreateStructureModal = () => {
    setStructFormData({
      name: "", fee_type: "tuition", class_id: "", amount: "",
      frequency: "one_time",
      due_date: istToday(),
      installments_allowed: false, description: ""
    });
    setEditingStructure(null);
    setFormError("");
    setIsStructureModalOpen(true);
  };

  const openEditStructureModal = (st: FeeStructure) => {
    setEditingStructure(st);
    setFormError("");
    setStructFormData({
      name: st.name || "",
      fee_type: st.fee_type || "tuition",
      class_id: st.class_id || "",
      amount: st.amount != null ? String(round2(st.amount)) : "",
      frequency: st.frequency || "one_time",
      due_date: st.due_date ? String(st.due_date).slice(0, 10) : "",
      installments_allowed: !!st.installments_allowed,
      description: st.description || ""
    });
    setIsStructureModalOpen(true);
  };

  const handleDeleteStructure = async (id: string) => {
    if (!confirm("Are you sure you want to delete this fee structure? It may affect future fee generation.")) return;
    try {
      await deleteFeeStructure(id, instParams);
      fetchStructures();
      fetchMetrics();
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete fee structure");
    }
  };

  const handleSaveStructure = async () => {
    try {
      setFormError("");
      if (!structFormData.name || !structFormData.fee_type || !structFormData.amount) {
        setFormError("Name, Fee Type, and Amount are required.");
        return;
      }
      if (!(Number(structFormData.amount) > 0)) {
        setFormError("Amount must be more than zero.");
        return;
      }
      setIsSaving(true);
      const payload: FeeStructurePayload = {
        name: structFormData.name,
        fee_type: structFormData.fee_type as FeeStructurePayload['fee_type'],
        amount: round2(structFormData.amount),
        class_id: structFormData.class_id || null,
        frequency: (structFormData.frequency || 'one_time') as FeeFrequency,
        due_date: structFormData.due_date || null,
        installments_allowed: structFormData.installments_allowed,
        description: structFormData.description,
        institute_id: instituteId,
      };

      if (editingStructure) {
        await updateFeeStructure(editingStructure.id, payload);
      } else {
        await createFeeStructure(payload);
      }
      setIsStructureModalOpen(false);
      fetchStructures();
      fetchMetrics();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save fee structure");
    } finally {
      setIsSaving(false);
    }
  };

  const showChildNames = isParent || studentAccounts.length > 1;
  const canLoadMore = !!pagination && pagination.page < pagination.totalPages;

  const renderSpinner = (label: string) => (
    <div className="flex flex-col items-center justify-center py-32 space-y-6">
      <div className="relative">
        <div className="absolute inset-0 bg-primary/20 rounded-full blur-xl animate-pulse" />
        <div className="h-16 w-16 bg-white dark:bg-zinc-800 rounded-2xl flex items-center justify-center shadow-2xl relative z-10 border border-border/50">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </div>
      <p className="text-primary font-bold tracking-widest uppercase text-sm animate-pulse">{label}</p>
    </div>
  );

  const renderError = (message: string, onRetry: () => void) => (
    <Card className="border-red-500/20 bg-red-50/50 dark:bg-red-950/20 rounded-3xl overflow-hidden mt-8 max-w-lg mx-auto shadow-xl shadow-red-500/5">
      <CardContent className="p-8 flex flex-col items-center text-center space-y-6">
        <div className="h-20 w-20 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
          <AlertCircle className="h-10 w-10 text-red-600 dark:text-red-400" />
        </div>
        <div className="space-y-2">
          <h3 className="text-xl font-bold text-red-700 dark:text-red-400">Couldn't Load</h3>
          <p className="text-sm text-red-600/80 dark:text-red-400/80 font-medium">{message}</p>
        </div>
        <Button variant="outline" className="rounded-xl border-red-200 hover:bg-red-100 hover:text-red-700 text-red-600 font-bold px-8 shadow-sm" onClick={onRetry}>
          Try Again
        </Button>
      </CardContent>
    </Card>
  );

  return (
    <DashboardLayout>
      <div className="space-y-8 page-enter pb-10">

        {/* PREMIUM HEADER */}
        <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between relative z-10">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/10 text-primary mb-2 border border-primary/20 shadow-sm">
              <ShieldCheck className="w-4 h-4" />
              <span className="text-xs font-bold tracking-wide uppercase">Secure Portal</span>
            </div>
            <h1 className="text-3xl md:text-5xl font-black tracking-tight bg-gradient-to-br from-foreground to-foreground/70 bg-clip-text text-transparent">
              {isStudentView ? "Fee Status" : "Fee Management"}
            </h1>
            <p className="text-muted-foreground text-sm md:text-base font-medium max-w-xl">
              {isStudentView
                ? "See your fees for this academic year, what is still due, and every payment made."
                : "Monitor institute collections, track overdue accounts, and manage your financial records seamlessly."}
            </p>
          </div>

          {/* Actions Contextual to Tabs */}
          <div className="flex gap-3 items-center">
            {isSuperAdmin && (
              <InstituteSelector
                selectedInstituteId={selectedInstituteId}
                onSelectInstitute={handleInstituteSelect}
              />
            )}
            {!isStudentView && !noInstitute && (
              <>
                {activeTab === "payments" && canRecord && (
                  <Button onClick={openCreateModal} className="shrink-0 h-12 px-6 rounded-2xl bg-gradient-to-r from-primary to-indigo-600 hover:from-primary/90 hover:to-indigo-600/90 shadow-lg shadow-primary/30 transition-transform active:scale-95 group">
                    <Plus className="h-5 w-5 mr-2 group-hover:rotate-90 transition-transform duration-300" />
                    <span className="font-bold tracking-wide">Record Payment</span>
                  </Button>
                )}
                {activeTab === "structures" && canRecord && (
                  <Button onClick={openCreateStructureModal} className="shrink-0 h-12 px-6 rounded-2xl bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-600/90 hover:to-indigo-600/90 shadow-lg shadow-purple-600/30 transition-transform active:scale-95 group">
                    <Plus className="h-5 w-5 mr-2 group-hover:rotate-90 transition-transform duration-300" />
                    <span className="font-bold tracking-wide">New Structure</span>
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {/* Super Admin - No Institute Selected */}
        {noInstitute && (
          <div className="flex flex-col items-center justify-center h-[400px] text-center gap-4">
            <div className="p-6 bg-gradient-to-br from-primary/10 to-blue-500/10 rounded-2xl border border-primary/20">
              <Building2 className="h-16 w-16 text-primary mx-auto mb-4" />
              <h3 className="text-lg font-semibold mb-2">Select an Institute</h3>
              <p className="text-sm text-muted-foreground max-w-md">
                Please select an institute from the dropdown above to view and manage fee records.
              </p>
            </div>
          </div>
        )}

        {/* Main Content - Only show when institute is selected (for super admin) or always (for others) */}
        {!noInstitute && (
          <>
            <Tabs defaultValue="payments" value={activeTab} onValueChange={setActiveTab} className="w-full space-y-8">

              {!isStudentView && (
                <TabsList className="bg-background/60 backdrop-blur-xl border border-border/50 p-1.5 rounded-2xl h-auto shadow-sm inline-flex flex-wrap">
                  <TabsTrigger value="payments" className="rounded-xl px-6 py-3 font-bold text-sm data-[state=active]:bg-white dark:data-[state=active]:bg-zinc-800 data-[state=active]:shadow-md transition-all">
                    <IndianRupee className="h-4 w-4 mr-2" />
                    Fee Ledger
                  </TabsTrigger>
                  <TabsTrigger value="defaulters" className="rounded-xl px-6 py-3 font-bold text-sm data-[state=active]:bg-white dark:data-[state=active]:bg-zinc-800 data-[state=active]:shadow-md transition-all">
                    <AlertCircle className="h-4 w-4 mr-2" />
                    Defaulters
                  </TabsTrigger>
                  <TabsTrigger value="structures" className="rounded-xl px-6 py-3 font-bold text-sm data-[state=active]:bg-white dark:data-[state=active]:bg-zinc-800 data-[state=active]:shadow-md transition-all">
                    <ShieldCheck className="h-4 w-4 mr-2" />
                    Fee Structures
                  </TabsTrigger>
                </TabsList>
              )}

              <TabsContent value="payments" className="space-y-8 mt-0 border-none p-0 outline-none">

                {/* ═══════════ STUDENT / PARENT VIEW ═══════════ */}
                {isStudentView && studentLoading && renderSpinner("Loading Fees...")}
                {isStudentView && !studentLoading && studentError && renderError(studentError, fetchStudentAccounts)}

                {isStudentView && !studentLoading && !studentError && (
                  <div className="space-y-8">
                    {/* Elegant Financial Summary */}
                    <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                      <Card className="relative overflow-hidden border-0 shadow-xl bg-gradient-to-br from-emerald-500 to-emerald-700 text-white rounded-3xl transition-transform hover:-translate-y-1 hover:shadow-2xl">
                        <div className="absolute top-0 right-0 p-6 opacity-10 pointer-events-none transform translate-x-4 -translate-y-4">
                          <CheckCircle2 className="w-32 h-32" />
                        </div>
                        <CardContent className="p-8 relative z-10 flex flex-col justify-between h-full min-h-[160px]">
                          <p className="text-emerald-100 font-semibold tracking-wider text-sm uppercase">Total Paid</p>
                          <p className="text-4xl lg:text-5xl font-black mt-2 drop-shadow-sm">{formatCurrency(studentTotals.paid)}</p>
                          <p className="text-emerald-100/90 text-xs font-medium mt-1">This academic year</p>
                        </CardContent>
                      </Card>

                      <Card className="relative overflow-hidden border-0 shadow-xl bg-gradient-to-br from-amber-500 to-orange-600 text-white rounded-3xl transition-transform hover:-translate-y-1 hover:shadow-2xl">
                        <div className="absolute top-0 right-0 p-6 opacity-10 pointer-events-none transform translate-x-4 -translate-y-4">
                          <Clock className="w-32 h-32" />
                        </div>
                        <CardContent className="p-8 relative z-10 flex flex-col justify-between h-full min-h-[160px]">
                          <p className="text-amber-100 font-semibold tracking-wider text-sm uppercase">Pending Dues</p>
                          <p className="text-4xl lg:text-5xl font-black mt-2 drop-shadow-sm">
                            {formatCurrency(studentTotals.pending)}
                          </p>
                          <p className="text-amber-100/90 text-xs font-medium mt-1">Due so far, not yet paid</p>
                        </CardContent>
                      </Card>

                      <Card className="border border-border/50 shadow-xl bg-white/50 dark:bg-zinc-900/50 backdrop-blur-xl rounded-3xl sm:col-span-2 lg:col-span-1 transition-transform hover:-translate-y-1">
                        <CardContent className="p-8 flex flex-col justify-center h-full space-y-5">
                          <div className="flex items-center justify-between">
                            <p className="text-sm font-bold text-muted-foreground uppercase tracking-wider">Overall Progress</p>
                            <Badge variant="secondary" className="font-black text-sm px-3 py-1 bg-primary/10 text-primary border-primary/20">
                              {studentTotals.pct}%
                            </Badge>
                          </div>
                          <Progress
                            value={studentTotals.pct}
                            className="h-4 rounded-full overflow-hidden bg-muted/50"
                          >
                            <div className="h-full bg-gradient-to-r from-emerald-400 to-emerald-600 w-full transition-all duration-1000 ease-out" style={{ transform: `translateX(-${100 - (studentTotals.pct || 0)}%)` }} />
                          </Progress>
                          <p className="text-sm font-medium text-muted-foreground">
                            <span className="text-foreground font-bold">{formatCurrency(studentTotals.cleared)}</span> cleared out of <span className="text-foreground font-bold">{formatCurrency(studentTotals.due)}</span> due so far
                          </p>
                        </CardContent>
                      </Card>
                    </div>

                    {studentAccounts.length === 0 && (
                      <Card className="border border-border/40 border-dashed bg-muted/10 rounded-3xl">
                        <CardContent className="py-20 flex flex-col items-center justify-center text-center space-y-4">
                          <div className="h-20 w-20 rounded-full bg-muted/50 flex items-center justify-center shadow-inner">
                            <Receipt className="h-10 w-10 text-muted-foreground/40" />
                          </div>
                          <div className="space-y-1">
                            <p className="text-lg font-bold text-foreground">No Student Record Found</p>
                            <p className="text-sm text-muted-foreground max-w-sm">
                              {isParent
                                ? "No student is linked to your account yet. Please contact the institute office."
                                : "Your login isn't linked to a student record yet. Please contact the institute office."}
                            </p>
                          </div>
                        </CardContent>
                      </Card>
                    )}

                    {/* One section per student (parents see each child by name) */}
                    {studentAccounts.map((acc) => (
                      <div key={acc.student.id} className="space-y-4">
                        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
                          <h2 className="text-xl font-bold tracking-tight flex items-center gap-2">
                            <Receipt className="h-6 w-6 text-primary" />
                            {showChildNames ? `${acc.student.name}'s Fees` : "Your Fees"}
                          </h2>
                          <p className="text-sm text-muted-foreground font-medium">
                            {classLabel(acc.student.class_name, acc.student.class_section ?? acc.student.section)}
                            {acc.student.roll_number ? ` · Roll ${acc.student.roll_number}` : ""}
                            {" · "}
                            <span className={cn("font-bold", acc.summary.totalDue > 0 ? "text-amber-600" : "text-emerald-600")}>
                              {acc.summary.totalDue > 0 ? `${formatCurrency(acc.summary.totalDue)} pending` : "All caught up"}
                            </span>
                          </p>
                        </div>

                        {acc.breakdown.length > 0 ? (
                          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                            {acc.breakdown.map((f) => {
                              const state = f.pending_amount <= 0 ? "paid" : f.total_paid > 0 ? "partial" : "pending";
                              return (
                                <Card
                                  key={f.id}
                                  className={cn(
                                    "relative overflow-hidden border rounded-2xl transition-all duration-300 hover:shadow-xl hover:-translate-y-1",
                                    state === "paid" ? "border-emerald-500/20 bg-emerald-50/30 dark:bg-emerald-950/20" :
                                      state === "partial" ? "border-blue-500/20 bg-blue-50/30 dark:bg-blue-950/20" :
                                        "border-amber-500/20 bg-amber-50/30 dark:bg-amber-950/20"
                                  )}
                                >
                                  <div className={cn(
                                    "absolute left-0 top-0 bottom-0 w-1",
                                    state === "paid" ? "bg-emerald-500" : state === "partial" ? "bg-blue-500" : "bg-amber-500"
                                  )} />
                                  <CardContent className="p-6 space-y-5">
                                    <div className="flex justify-between items-start gap-3">
                                      <div className="flex items-center gap-3">
                                        <div className={cn("h-12 w-12 rounded-2xl flex items-center justify-center shrink-0 shadow-sm", getStatusIconColor(state))}>
                                          {state === "paid" ? <CheckCircle2 className="h-6 w-6" /> : <Clock className="h-6 w-6" />}
                                        </div>
                                        <div>
                                          <p className="font-bold text-foreground tracking-tight">{f.name}</p>
                                          <p className="text-xs font-medium text-muted-foreground mt-0.5 capitalize">
                                            {f.fee_type?.replace(/_/g, ' ')} · {FREQUENCY_LABEL[f.frequency] || f.frequency}
                                          </p>
                                          {f.due_date && (
                                            <p className="text-xs font-medium text-muted-foreground mt-0.5 flex items-center gap-1">
                                              <Calendar className="h-3 w-3" /> Due by {formatDate(f.due_date)}
                                            </p>
                                          )}
                                        </div>
                                      </div>
                                      {getStatusBadge(state)}
                                    </div>

                                    <div className="space-y-1.5 text-sm">
                                      <div className="flex justify-between">
                                        <span className="text-muted-foreground font-medium">Due so far</span>
                                        <span className="font-bold">{formatCurrency(f.amount_due)}</span>
                                      </div>
                                      {isRecurring(f.frequency) && (
                                        <p className="text-xs text-muted-foreground text-right">
                                          {formatCurrency(f.amount)} {PER_PERIOD[f.frequency] || ""} · {formatCurrency(f.year_total)} for the year
                                        </p>
                                      )}
                                      <div className="flex justify-between">
                                        <span className="text-muted-foreground font-medium">Paid</span>
                                        <span className="font-bold text-emerald-600">{formatCurrency(f.total_paid)}</span>
                                      </div>
                                      <Separator />
                                      <div className="flex justify-between items-end pt-1">
                                        <span className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Pending</span>
                                        <span className="text-2xl font-black tracking-tight">{formatCurrency(f.pending_amount)}</span>
                                      </div>
                                    </div>
                                  </CardContent>
                                </Card>
                              );
                            })}
                          </div>
                        ) : (
                          <Card className="border border-border/40 border-dashed bg-muted/10 rounded-3xl">
                            <CardContent className="py-12 text-center">
                              <p className="text-sm text-muted-foreground font-medium">
                                No fees have been set for {showChildNames ? acc.student.name : "you"} this academic year.
                              </p>
                            </CardContent>
                          </Card>
                        )}

                        {acc.payments.length > 0 && (
                          <Card className="border border-border/50 shadow-sm rounded-2xl overflow-hidden">
                            <CardHeader className="pb-2">
                              <CardTitle className="text-base font-bold">Payment History</CardTitle>
                            </CardHeader>
                            <CardContent className="p-0">
                              <div className="divide-y divide-border/50">
                                {acc.payments.map((p) => (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={() => setSelectedFee(p)}
                                    className="w-full flex flex-wrap items-center justify-between gap-3 px-6 py-3 text-left hover:bg-muted/30 transition-colors group"
                                  >
                                    <div className="min-w-0">
                                      <p className="font-semibold text-sm">{p.fee_name || p.fee_type?.replace(/_/g, ' ') || 'Fee Payment'}</p>
                                      <p className="text-xs text-muted-foreground flex items-center gap-1">
                                        <Calendar className="h-3 w-3" /> {formatDate(p.paid_date)}
                                        {p.receipt_number && <span className="font-mono ml-2">{p.receipt_number}</span>}
                                      </p>
                                    </div>
                                    <div className="flex items-center gap-3">
                                      <span className="font-black">{formatCurrency(p.paid_amount)}</span>
                                      {getStatusBadge(p.status)}
                                      <ArrowRight className="h-4 w-4 text-primary transform group-hover:translate-x-1 transition-transform" />
                                    </div>
                                  </button>
                                ))}
                              </div>
                            </CardContent>
                          </Card>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* ═══════════ ADMIN VIEW ═══════════ */}
                {!isStudentView && (
                  <div className="space-y-8">
                    {/* Dashboard Summary Metrics (current academic year, due so far) */}
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <Card className="border-0 shadow-lg bg-white/60 dark:bg-zinc-900/60 backdrop-blur-xl rounded-2xl overflow-hidden group">
                        <div className="absolute inset-0 bg-gradient-to-br from-primary/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
                        <CardContent className="p-6 flex items-center gap-4 relative z-10">
                          <div className="h-14 w-14 rounded-2xl bg-primary/15 flex items-center justify-center shrink-0 shadow-sm border border-primary/20">
                            <Wallet className="h-7 w-7 text-primary" />
                          </div>
                          <div>
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Due So Far</p>
                            <p className="text-2xl font-black">{formatCurrency(globalMetrics.total)}</p>
                          </div>
                        </CardContent>
                      </Card>

                      <Card className="border-0 shadow-lg bg-white/60 dark:bg-zinc-900/60 backdrop-blur-xl rounded-2xl overflow-hidden group">
                        <div className="absolute inset-0 bg-gradient-to-br from-emerald-500/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
                        <CardContent className="p-6 flex items-center gap-4 relative z-10">
                          <div className="h-14 w-14 rounded-2xl bg-emerald-500/15 flex items-center justify-center shrink-0 shadow-sm border border-emerald-500/20">
                            <TrendingUp className="h-7 w-7 text-emerald-600 dark:text-emerald-400" />
                          </div>
                          <div>
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Collected</p>
                            <p className="text-2xl font-black">{formatCurrency(globalMetrics.paid)}</p>
                          </div>
                        </CardContent>
                      </Card>

                      <Card className="border-0 shadow-lg bg-white/60 dark:bg-zinc-900/60 backdrop-blur-xl rounded-2xl overflow-hidden group">
                        <div className="absolute inset-0 bg-gradient-to-br from-amber-500/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
                        <CardContent className="p-6 flex items-center gap-4 relative z-10">
                          <div className="h-14 w-14 rounded-2xl bg-amber-500/15 flex items-center justify-center shrink-0 shadow-sm border border-amber-500/20">
                            <Clock className="h-7 w-7 text-amber-600 dark:text-amber-400" />
                          </div>
                          <div>
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Pending Fees</p>
                            <p className="text-2xl font-black">{formatCurrency(globalMetrics.pending)}</p>
                          </div>
                        </CardContent>
                      </Card>

                      <Card
                        onClick={() => setActiveTab("defaulters")}
                        className="border-0 shadow-lg bg-white/60 dark:bg-zinc-900/60 backdrop-blur-xl rounded-2xl overflow-hidden group cursor-pointer"
                      >
                        <div className="absolute inset-0 bg-gradient-to-br from-red-500/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
                        <CardContent className="p-6 flex items-center gap-4 relative z-10">
                          <div className="h-14 w-14 rounded-2xl bg-red-500/15 flex items-center justify-center shrink-0 shadow-sm border border-red-500/20">
                            <Users className="h-7 w-7 text-red-600 dark:text-red-400" />
                          </div>
                          <div>
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Students With Dues</p>
                            <p className="text-2xl font-black">{globalMetrics.defaulters}</p>
                          </div>
                        </CardContent>
                      </Card>
                    </div>

                    {/* Premium Table Controls */}
                    <div className="flex flex-col gap-4 md:flex-row md:items-center bg-white/40 dark:bg-zinc-900/40 p-2 rounded-2xl shadow-sm border border-border/50 backdrop-blur-md">
                      <div className="relative flex-1">
                        <Search className="absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground/60" />
                        <Input
                          placeholder="Search by student name, roll number or receipt..."
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          className="pl-11 h-12 rounded-xl border-none bg-transparent shadow-none focus-visible:ring-1 focus-visible:ring-primary/20 text-base"
                        />
                      </div>
                      <div className="hidden md:block w-px h-8 bg-border/60 mx-2" />
                      <div className="flex items-center gap-2 px-2 pb-2 md:pb-0">
                        <Select value={classFilter} onValueChange={setClassFilter}>
                          <SelectTrigger className="w-[180px] h-10 rounded-lg bg-background border-border/60 font-medium">
                            <SelectValue placeholder="All Classes" />
                          </SelectTrigger>
                          <SelectContent className="rounded-xl shadow-xl border-border/50">
                            <SelectItem value="all" className="font-medium">All Classes</SelectItem>
                            {classes.map(c => <SelectItem key={c.id} value={c.id}>{c.name} {c.section}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        <Select value={statusFilter} onValueChange={setStatusFilter}>
                          <SelectTrigger className="w-[160px] h-10 rounded-lg bg-background border-border/60 font-medium">
                            <SelectValue placeholder="All Status" />
                          </SelectTrigger>
                          <SelectContent className="rounded-xl shadow-xl border-border/50">
                            <SelectItem value="all" className="font-medium">All Status</SelectItem>
                            <SelectItem value="paid">Paid</SelectItem>
                            <SelectItem value="partial">Partial</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    {/* Premium Data Table */}
                    {!loading && !error && fees.length > 0 && (
                      <Card className="border-0 shadow-xl bg-white/50 dark:bg-zinc-900/50 backdrop-blur-2xl rounded-3xl overflow-hidden ring-1 ring-border/50">
                        <CardContent className="p-0">
                          <Table>
                            <TableHeader className="bg-muted/30 border-b border-border/50">
                              <TableRow className="hover:bg-transparent">
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 px-6 rounded-tl-3xl">Student Info</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Class</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Fee</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Amount Paid</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Paid On</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Receipt</TableHead>
                                <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Status</TableHead>
                                <TableHead className="text-right font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 px-6 rounded-tr-3xl">Actions</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {fees.map((fee, idx) => (
                                <TableRow
                                  key={fee.id}
                                  className="hover:bg-background/80 transition-colors border-b border-border/40 group relative"
                                  style={{ animationDelay: `${Math.min(idx, 20) * 40}ms` }}
                                >
                                  <TableCell className="px-6 py-4">
                                    <div className="flex items-center gap-3">
                                      <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center border border-primary/20 shrink-0">
                                        <span className="font-bold tracking-tight text-primary">
                                          {fee.student_name ? fee.student_name.charAt(0).toUpperCase() : '#'}
                                        </span>
                                      </div>
                                      <div>
                                        <p className="font-bold text-foreground">{fee.student_name || 'Unknown student'}</p>
                                        <p className="text-xs text-muted-foreground/80 font-mono tracking-tight mt-0.5">Roll: {fee.roll_number || '—'}</p>
                                      </div>
                                    </div>
                                  </TableCell>
                                  <TableCell className="py-4">
                                    <Badge variant="secondary" className="bg-muted/50 hover:bg-muted font-bold px-2.5 py-1">
                                      {classLabel(fee.class_name, fee.section)}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="py-4">
                                    <p className="font-medium text-sm">{fee.fee_name || 'Fee Entry'}</p>
                                    <p className="text-xs text-muted-foreground capitalize">
                                      {fee.fee_type?.replace(/_/g, ' ')}{isRecurring(fee.frequency) ? ` · ${FREQUENCY_LABEL[fee.frequency as string]}` : ''}
                                    </p>
                                  </TableCell>
                                  <TableCell className="py-4 space-y-1">
                                    <p className="font-black text-foreground tracking-tight">{formatCurrency(fee.paid_amount)}</p>
                                    {fee.fee_amount_due != null && (
                                      <p className="text-xs font-semibold text-muted-foreground">
                                        of {formatCurrency(fee.fee_amount_due)} due
                                      </p>
                                    )}
                                  </TableCell>
                                  <TableCell className="py-4">
                                    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-muted/30 text-xs font-medium text-muted-foreground">
                                      <Calendar className="h-3 w-3" />
                                      {formatDate(fee.paid_date)}
                                    </div>
                                  </TableCell>
                                  <TableCell className="py-4">
                                    <span className="font-mono text-xs">{fee.receipt_number || '—'}</span>
                                  </TableCell>
                                  <TableCell className="py-4">
                                    {getStatusBadge(fee.status)}
                                  </TableCell>
                                  <TableCell className="text-right px-6 py-4">
                                    <div className="flex items-center justify-end gap-2 relative z-10">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setSelectedFee(fee)}
                                        className="rounded-xl border-border/60 hover:bg-primary hover:text-primary-foreground hover:border-transparent transition-all shadow-sm font-semibold"
                                      >
                                        Details
                                      </Button>
                                      {canRecord && (
                                        <Button
                                          variant="ghost"
                                          size="icon"
                                          onClick={(e) => { e.stopPropagation(); openEditModal(fee); }}
                                          className="h-8 w-8 rounded-lg hover:bg-blue-100 hover:text-blue-700 text-muted-foreground transition-colors"
                                        >
                                          <Edit3 className="h-4 w-4" />
                                        </Button>
                                      )}
                                      {canDelete && (
                                        <Button
                                          variant="ghost"
                                          size="icon"
                                          onClick={(e) => { e.stopPropagation(); handleDelete(fee.id); }}
                                          className="h-8 w-8 rounded-lg hover:bg-red-100 hover:text-red-700 text-muted-foreground transition-colors"
                                        >
                                          <Trash2 className="h-4 w-4" />
                                        </Button>
                                      )}
                                    </div>
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-6 py-4 border-t border-border/50 bg-muted/10">
                            <p className="text-xs font-medium text-muted-foreground">
                              Showing {fees.length} of {pagination?.total ?? fees.length} payments
                            </p>
                            {canLoadMore && (
                              <Button variant="outline" size="sm" onClick={loadMore} disabled={loadingMore} className="rounded-xl font-semibold">
                                {loadingMore ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                                Load more
                              </Button>
                            )}
                          </div>
                        </CardContent>
                      </Card>
                    )}

                    {/* Empty State */}
                    {!loading && !error && fees.length === 0 && (
                      <Card className="border border-border/40 border-dashed bg-white/20 dark:bg-zinc-900/20 backdrop-blur-sm rounded-3xl">
                        <CardContent className="py-24 text-center space-y-5">
                          <div className="h-24 w-24 rounded-3xl bg-muted/50 flex items-center justify-center mx-auto shadow-inner border border-border/50 rotate-3">
                            <FileText className="h-12 w-12 text-muted-foreground/40 -rotate-3" />
                          </div>
                          <div className="space-y-2">
                            <p className="text-xl font-bold text-foreground">No Records Found</p>
                            <p className="text-muted-foreground text-sm font-medium max-w-md mx-auto">
                              There are currently no fee records matching your criteria. Try adjusting your filters or create a new entry.
                            </p>
                          </div>
                          {canRecord && (
                            <Button onClick={openCreateModal} className="rounded-xl shadow-lg shadow-primary/20" variant="secondary">
                              <Plus className="h-4 w-4 mr-2" /> Record First Payment
                            </Button>
                          )}
                        </CardContent>
                      </Card>
                    )}

                    {/* Global Ledgers States */}
                    {loading && renderSpinner("Retrieving Ledger...")}
                    {error && !loading && renderError(error, fetchData)}
                  </div>
                )}
              </TabsContent>

              {/* ═══════════ DEFAULTERS VIEW ═══════════ */}
              {!isStudentView && (
                <TabsContent value="defaulters" className="space-y-8 mt-0 border-none p-0 outline-none">
                  <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between bg-white/40 dark:bg-zinc-900/40 p-4 rounded-2xl shadow-sm border border-border/50 backdrop-blur-md">
                    <div>
                      <p className="font-bold text-foreground">Students with fees pending</p>
                      <p className="text-xs text-muted-foreground font-medium">
                        Dues so far this academic year. Monthly / quarterly fees count the periods that have started.
                      </p>
                    </div>
                    <Select value={defaulterClass} onValueChange={setDefaulterClass}>
                      <SelectTrigger className="w-[200px] h-10 rounded-lg bg-background border-border/60 font-medium">
                        <SelectValue placeholder="All Classes" />
                      </SelectTrigger>
                      <SelectContent className="rounded-xl shadow-xl border-border/50">
                        <SelectItem value="all" className="font-medium">All Classes</SelectItem>
                        {classes.map(c => <SelectItem key={c.id} value={c.id}>{c.name} {c.section}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>

                  {defaultersLoading && renderSpinner("Finding Dues...")}
                  {!defaultersLoading && defaultersError && renderError(defaultersError, fetchDefaulters)}

                  {!defaultersLoading && !defaultersError && defaulters.length === 0 && (
                    <Card className="border border-border/40 border-dashed bg-white/20 dark:bg-zinc-900/20 backdrop-blur-sm rounded-3xl">
                      <CardContent className="py-24 text-center space-y-3">
                        <CheckCircle2 className="h-12 w-12 text-emerald-500 mx-auto" />
                        <p className="text-xl font-bold text-foreground">No Pending Dues</p>
                        <p className="text-muted-foreground text-sm font-medium">Every student in this selection has paid what is due so far.</p>
                      </CardContent>
                    </Card>
                  )}

                  {!defaultersLoading && !defaultersError && defaulters.length > 0 && (
                    <Card className="border-0 shadow-xl bg-white/50 dark:bg-zinc-900/50 backdrop-blur-2xl rounded-3xl overflow-hidden ring-1 ring-border/50">
                      <CardContent className="p-0">
                        <Table>
                          <TableHeader className="bg-muted/30 border-b border-border/50">
                            <TableRow className="hover:bg-transparent">
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 px-6">Student</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Class</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Contact</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 text-right">Due So Far</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 text-right">Paid</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 text-right px-6">Pending</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {defaulters.map((d) => (
                              <TableRow key={d.id} className="hover:bg-background/80 transition-colors border-b border-border/40">
                                <TableCell className="px-6 py-4">
                                  <p className="font-bold text-foreground">{d.name}</p>
                                  <p className="text-xs text-muted-foreground/80 font-mono tracking-tight mt-0.5">Roll: {d.roll_number || '—'}</p>
                                </TableCell>
                                <TableCell className="py-4">
                                  <Badge variant="secondary" className="bg-muted/50 font-bold px-2.5 py-1">{classLabel(d.class_name, d.section)}</Badge>
                                </TableCell>
                                <TableCell className="py-4 text-sm">
                                  {d.parent_phone || d.phone ? (
                                    <span className="inline-flex items-center gap-1.5 font-medium">
                                      <Phone className="h-3 w-3 text-muted-foreground" />
                                      {d.parent_phone || d.phone}
                                      {d.parent_phone && d.parent_name ? <span className="text-xs text-muted-foreground">({d.parent_name})</span> : null}
                                    </span>
                                  ) : <span className="text-muted-foreground">—</span>}
                                </TableCell>
                                <TableCell className="py-4 text-right font-medium">{formatCurrency(d.total_fee)}</TableCell>
                                <TableCell className="py-4 text-right font-medium text-emerald-600">{formatCurrency(d.total_paid)}</TableCell>
                                <TableCell className="py-4 text-right px-6 font-black text-red-600">{formatCurrency(d.pending_amount)}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                        <div className="flex items-center justify-between px-6 py-4 border-t border-border/50 bg-muted/10 text-sm">
                          <span className="font-medium text-muted-foreground">{defaulters.length} student{defaulters.length === 1 ? '' : 's'}</span>
                          <span className="font-bold">
                            Total pending: <span className="text-red-600">{formatCurrency(round2(defaulters.reduce((s, d) => s + (Number(d.pending_amount) || 0), 0)))}</span>
                          </span>
                        </div>
                      </CardContent>
                    </Card>
                  )}
                </TabsContent>
              )}

              {/* ═══════════ FEE STRUCTURES VIEW ═══════════ */}
              {!isStudentView && (
                <TabsContent value="structures" className="space-y-8 mt-0 border-none p-0 outline-none">
                  {!structuresLoading && !structuresError && structures.length > 0 && (
                    <Card className="border-0 shadow-xl bg-white/50 dark:bg-zinc-900/50 backdrop-blur-2xl rounded-3xl overflow-hidden ring-1 ring-border/50">
                      <CardContent className="p-0">
                        <Table>
                          <TableHeader className="bg-muted/30 border-b border-border/50">
                            <TableRow className="hover:bg-transparent">
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 px-6 rounded-tl-3xl">Structure Name</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Target Class</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Fee Type</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Amount</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Frequency</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Due Date</TableHead>
                              <TableHead className="font-bold text-muted-foreground uppercase tracking-widest text-xs h-14">Installments</TableHead>
                              <TableHead className="text-right font-bold text-muted-foreground uppercase tracking-widest text-xs h-14 px-6 rounded-tr-3xl">Actions</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {structures.map((st, idx) => (
                              <TableRow
                                key={st.id}
                                className="hover:bg-background/80 transition-colors border-b border-border/40 group relative"
                                style={{ animationDelay: `${idx * 40}ms` }}
                              >
                                <TableCell className="px-6 py-4">
                                  <p className="font-bold text-foreground">{st.name}</p>
                                  {st.description && <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1 max-w-[200px]">{st.description}</p>}
                                  {st.academic_year && <p className="text-xs text-muted-foreground mt-0.5">{st.academic_year}</p>}
                                </TableCell>
                                <TableCell className="py-4">
                                  <Badge variant="secondary" className="bg-muted/50 font-bold px-2.5 py-1">
                                    {st.class_name ? `${st.class_name} ${st.section || ''}` : "All Classes"}
                                  </Badge>
                                </TableCell>
                                <TableCell className="py-4">
                                  <p className="font-medium text-sm capitalize">
                                    {st.fee_type?.replace(/_/g, ' ')}
                                  </p>
                                </TableCell>
                                <TableCell className="py-4">
                                  <p className="font-black text-foreground tracking-tight">{formatCurrency(st.amount)}</p>
                                </TableCell>
                                <TableCell className="py-4">
                                  <Badge variant="secondary" className="bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border border-indigo-500/20 font-bold capitalize">
                                    {(st.frequency || 'one_time').replace(/_/g, ' ')}
                                  </Badge>
                                </TableCell>
                                <TableCell className="py-4">
                                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-muted/30 text-xs font-medium text-muted-foreground">
                                    {st.due_date ? formatDate(st.due_date) : 'N/A'}
                                  </div>
                                </TableCell>
                                <TableCell className="py-4">
                                  {st.installments_allowed ? (
                                    <Badge variant="outline" className="text-emerald-600 bg-emerald-500/10 border-emerald-500/20">Allowed</Badge>
                                  ) : (
                                    <Badge variant="outline" className="text-muted-foreground bg-muted/30">Not Allowed</Badge>
                                  )}
                                </TableCell>
                                <TableCell className="text-right px-6 py-4">
                                  <div className="flex items-center justify-end gap-2 relative z-10">
                                    {canRecord && (
                                      <Button variant="ghost" size="icon" onClick={() => openEditStructureModal(st)} className="h-8 w-8 rounded-lg hover:bg-blue-100 hover:text-blue-700 text-muted-foreground transition-colors">
                                        <Edit3 className="h-4 w-4" />
                                      </Button>
                                    )}
                                    {canDelete && (
                                      <Button variant="ghost" size="icon" onClick={() => handleDeleteStructure(st.id)} className="h-8 w-8 rounded-lg hover:bg-red-100 hover:text-red-700 text-muted-foreground transition-colors">
                                        <Trash2 className="h-4 w-4" />
                                      </Button>
                                    )}
                                  </div>
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </CardContent>
                    </Card>
                  )}

                  {/* Empty State */}
                  {!structuresLoading && !structuresError && structures.length === 0 && (
                    <Card className="border border-border/40 border-dashed bg-white/20 dark:bg-zinc-900/20 backdrop-blur-sm rounded-3xl">
                      <CardContent className="py-24 text-center space-y-5">
                        <div className="h-24 w-24 rounded-3xl bg-muted/50 flex items-center justify-center mx-auto shadow-inner border border-border/50 rotate-3">
                          <ShieldCheck className="h-12 w-12 text-muted-foreground/40 -rotate-3" />
                        </div>
                        <div className="space-y-2">
                          <p className="text-xl font-bold text-foreground">No Fee Structures Defined</p>
                          <p className="text-muted-foreground text-sm font-medium max-w-md mx-auto">
                            Create standard fee structures like Tuition, Transport, or Exam fees to easily assign them to classes and streamline collections.
                          </p>
                        </div>
                        {canRecord && (
                          <Button onClick={openCreateStructureModal} className="rounded-xl shadow-lg shadow-purple-600/20 bg-purple-600 hover:bg-purple-700">
                            <Plus className="h-4 w-4 mr-2" /> Define First Structure
                          </Button>
                        )}
                      </CardContent>
                    </Card>
                  )}

                  {!structuresLoading && structuresError && renderError(structuresError, fetchStructures)}

                  {structuresLoading && (
                    <div className="flex flex-col items-center justify-center py-32 space-y-6">
                      <Loader2 className="h-8 w-8 animate-spin text-primary" />
                    </div>
                  )}
                </TabsContent>
              )}

            </Tabs>

            {/* Premium Fee Detail Dialog */}
            <Dialog open={!!selectedFee} onOpenChange={(open) => !open && setSelectedFee(null)}>
              <DialogContent className="sm:max-w-lg p-0 border-0 shadow-2xl overflow-hidden rounded-[2rem] bg-white dark:bg-zinc-950">
                {selectedFee && (() => {
                  const feeDue = selectedFee.fee_amount_due ?? selectedFee.amount;
                  const totalPaidForFee = selectedFee.fee_total_paid ?? selectedFee.paid_amount ?? 0;
                  const balanceDue = Math.max(0, round2(Number(feeDue) - Number(totalPaidForFee)));
                  return (
                    <>
                      <div className="bg-gradient-to-br from-muted/50 to-muted/10 p-8 border-b border-border/50 relative">
                        <div className="absolute top-0 right-0 p-8 opacity-5">
                          <Receipt className="w-40 h-40" />
                        </div>
                        <DialogHeader className="relative z-10 space-y-4">
                          <div className="flex justify-between items-start">
                            <div className="bg-primary/10 text-primary p-3 rounded-2xl inline-flex custom-shadow-sm border border-primary/20">
                              <Receipt className="h-8 w-8" />
                            </div>
                            <Badge variant="outline" className="bg-background/80 backdrop-blur-sm font-mono tracking-tight text-xs shadow-sm">
                              {selectedFee.receipt_number || 'No receipt no.'}
                            </Badge>
                          </div>
                          <div>
                            <DialogTitle className="text-3xl font-black tracking-tight flex flex-col gap-1">
                              <span>Payment Receipt</span>
                              <span className="text-lg font-medium text-muted-foreground">
                                {selectedFee.fee_name || selectedFee.fee_type?.replace(/_/g, ' ') || 'General Fee Payment'}
                              </span>
                            </DialogTitle>
                          </div>
                        </DialogHeader>
                      </div>

                      <div className="p-8 space-y-8 bg-background relative z-10">
                        <div className="grid grid-cols-2 gap-x-8 gap-y-6">
                          {selectedFee.student_name && (
                            <div className="space-y-1.5">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Billed To</p>
                              <p className="text-base font-bold text-foreground">{selectedFee.student_name}</p>
                              <p className="text-sm font-medium text-muted-foreground">
                                {classLabel(selectedFee.class_name, selectedFee.section)}
                                {selectedFee.roll_number ? ` · Roll ${selectedFee.roll_number}` : ''}
                              </p>
                            </div>
                          )}
                          <div className="space-y-1.5">
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Status</p>
                            <div className="pt-1">{getStatusBadge(selectedFee.status)}</div>
                          </div>
                        </div>

                        <div className="rounded-2xl border border-border/50 overflow-hidden shadow-sm">
                          <div className="bg-muted/30 px-5 py-3 border-b border-border/50 flex justify-between items-center">
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Transaction Summary</p>
                          </div>
                          <div className="px-5 py-4 space-y-4">
                            <div className="flex justify-between items-center">
                              <p className="text-sm font-bold text-muted-foreground">
                                {isRecurring(selectedFee.frequency) ? `Fee due so far (${formatCurrency(selectedFee.total_fee_amount ?? selectedFee.amount)} ${PER_PERIOD[selectedFee.frequency as string] || ''})` : 'Fee Amount'}
                              </p>
                              <p className="text-base font-bold text-foreground">{formatCurrency(feeDue)}</p>
                            </div>
                            <div className="flex justify-between items-center">
                              <p className="text-sm font-bold text-muted-foreground">This Payment</p>
                              <p className="text-base font-bold text-emerald-600">{formatCurrency(selectedFee.paid_amount ?? 0)}</p>
                            </div>
                            <div className="flex justify-between items-center">
                              <p className="text-sm font-bold text-muted-foreground">Total Paid for this Fee</p>
                              <p className="text-base font-bold text-foreground">{formatCurrency(totalPaidForFee)}</p>
                            </div>
                            <Separator />
                            <div className="flex justify-between items-center pt-1">
                              <p className="text-base font-black text-foreground">Balance Due</p>
                              <p className="text-2xl font-black text-foreground">{formatCurrency(balanceDue)}</p>
                            </div>
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-x-8 gap-y-6 bg-muted/20 p-5 rounded-2xl border border-border/40">
                          <div className="space-y-1">
                            <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-1.5"><CheckCircle2 className="h-3 w-3 " /> Paid Date</p>
                            <p className="text-sm font-bold text-foreground">{formatDate(selectedFee.paid_date, "long")}</p>
                          </div>
                          {selectedFee.payment_method && (
                            <div className="space-y-1">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-1.5"><CreditCard className="h-3 w-3 " /> Payment Method</p>
                              <p className="text-sm font-bold text-foreground capitalize flex items-center gap-2">
                                {selectedFee.payment_method.replace(/_/g, ' ')}
                              </p>
                            </div>
                          )}
                          {selectedFee.recorded_by_name && (
                            <div className="col-span-2 space-y-1">
                              <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-1.5"><FileText className="h-3 w-3 " /> Recorded By</p>
                              <p className="text-sm font-bold text-foreground">{selectedFee.recorded_by_name}</p>
                            </div>
                          )}
                        </div>

                        {selectedFee.remarks && (
                          <div className="space-y-2 p-5 bg-amber-500/5 border border-amber-500/20 rounded-2xl shadow-sm">
                            <p className="text-xs font-bold text-amber-700/80 dark:text-amber-500/80 uppercase tracking-widest flex items-center gap-1.5">
                              <FileText className="h-3 w-3" /> Note
                            </p>
                            <p className="text-sm font-medium text-foreground leading-relaxed">{selectedFee.remarks}</p>
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
              </DialogContent>
            </Dialog>
            {/* Premium Create / Edit Dialog */}
            <Dialog open={isSubmitModalOpen} onOpenChange={setIsSubmitModalOpen}>
              <DialogContent className="sm:max-w-xl p-0 border-0 shadow-2xl overflow-hidden rounded-[2rem] bg-white dark:bg-zinc-950">
                <div className="bg-gradient-to-br from-primary/10 to-transparent p-6 border-b border-border/50 relative">
                  <div className="absolute right-0 top-0 p-6 opacity-5 pointer-events-none">
                    {editingFeePayment ? <Edit3 className="w-32 h-32" /> : <Wallet className="w-32 h-32" />}
                  </div>
                  <DialogHeader className="relative z-10">
                    <DialogTitle className="text-2xl font-black tracking-tight flex items-center gap-2">
                      <div className="bg-primary text-primary-foreground p-2 rounded-xl shadow-md border border-primary/20">
                        {editingFeePayment ? <Edit3 className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
                      </div>
                      {editingFeePayment ? "Edit Payment Record" : "New Fee Payment"}
                    </DialogTitle>
                    <div className="text-sm font-medium text-muted-foreground mt-2">
                      {editingFeePayment ? "Update details for an existing fee payment." : "Create a new fee ledger entry securely."}
                    </div>
                  </DialogHeader>
                </div>

                <div className="p-6 space-y-5 bg-background relative z-10 max-h-[70vh] overflow-y-auto custom-scrollbar">
                  {formError && (
                    <div className="p-4 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-600 dark:text-red-400 text-sm font-bold flex items-center gap-2">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      {formError}
                    </div>
                  )}

                  {editingFeePayment ? (
                    <div className="rounded-xl border border-border/60 bg-muted/20 p-4 space-y-3">
                      <div className="grid grid-cols-3 gap-3 text-sm">
                        <div>
                          <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Student</p>
                          <p className="font-bold">{editingFeePayment.student_name || '—'}</p>
                          {editingFeePayment.roll_number && <p className="text-xs text-muted-foreground">Roll {editingFeePayment.roll_number}</p>}
                        </div>
                        <div>
                          <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Class</p>
                          <p className="font-bold">{classLabel(editingFeePayment.class_name, editingFeePayment.section)}</p>
                        </div>
                        <div>
                          <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Fee</p>
                          <p className="font-bold">{editingFeePayment.fee_name || editingFeePayment.fee_type?.replace(/_/g, ' ') || '—'}</p>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                        <Lock className="h-3 w-3" /> Student and fee can't be changed on a saved payment. To change them, delete this payment and record it again.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-4">
                        <div className="space-y-1.5 focus-within:text-primary transition-colors">
                          <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Class <span className="text-red-500">*</span></label>
                          <Select value={formData.class_id} onValueChange={handleClassChange}>
                            <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium">
                              <SelectValue placeholder="Select class" />
                            </SelectTrigger>
                            <SelectContent className="rounded-xl shadow-xl border-border/50 max-h-56">
                              {classes.map(c => <SelectItem key={c.id} value={c.id}>{c.name} {c.section}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-1.5 focus-within:text-primary transition-colors">
                          <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Student <span className="text-red-500">*</span></label>
                          <Select value={formData.student_id} onValueChange={handleStudentChange} disabled={!formData.class_id}>
                            <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium disabled:opacity-50">
                              <SelectValue placeholder="Select student" />
                            </SelectTrigger>
                            <SelectContent className="rounded-xl shadow-xl border-border/50 max-h-56">
                              {formStudents.map(s => <SelectItem key={s.id} value={s.id}>{s.name} ({s.roll_number})</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      <div className="space-y-1.5 focus-within:text-primary transition-colors relative">
                        <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground flex items-center justify-between">
                          <span>Fee Type / Structure <span className="text-red-500">*</span></span>
                          {studentFeesLoading && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
                        </label>
                        <Select value={formData.fee_structure_id} onValueChange={handleStructureChange} disabled={!formData.student_id || studentFeesLoading}>
                          <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium disabled:opacity-50">
                            <SelectValue placeholder="Select fee type" />
                          </SelectTrigger>
                          <SelectContent className="rounded-xl shadow-xl border-border/50 max-h-56">
                            {formStructures.length === 0 ? (
                              <div className="p-4 text-center text-sm text-muted-foreground">No fees found for this student</div>
                            ) : formStructures.map(f => (
                              <SelectItem key={f.id} value={f.id} disabled={f.max_payable <= 0}>
                                <div className="flex justify-between items-center w-full min-w-[200px] gap-4">
                                  <span>
                                    {f.name}
                                    <span className="text-muted-foreground ml-1">
                                      ({f.fee_type?.replace(/_/g, ' ')}{isRecurring(f.frequency) ? `, ${FREQUENCY_LABEL[f.frequency]}` : ''})
                                    </span>
                                  </span>
                                  {f.pending_amount > 0 ? (
                                    <Badge variant="destructive" className="bg-red-500/10 text-red-600 border-red-500/20 font-bold ml-4">
                                      Due: {formatCurrency(f.pending_amount)}
                                    </Badge>
                                  ) : f.max_payable > 0 ? (
                                    <Badge variant="outline" className="bg-blue-500/10 text-blue-600 border-blue-500/20 font-bold ml-4">
                                      Up to date
                                    </Badge>
                                  ) : (
                                    <Badge variant="outline" className="bg-emerald-500/10 text-emerald-600 border-emerald-500/20 font-bold ml-4">
                                      Paid
                                    </Badge>
                                  )}
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </>
                  )}

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 focus-within:text-primary transition-colors hover:text-primary">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Paid Amount (₹) <span className="text-red-500">*</span></label>
                      <Input
                        type="number"
                        min={0.01}
                        step={0.01}
                        max={maxPayable ?? undefined}
                        value={formData.paid_amount}
                        onChange={e => setFormData(p => ({ ...p, paid_amount: e.target.value }))}
                        placeholder="0.00"
                        className="h-11 rounded-xl shadow-sm border-border/60 font-bold text-lg"
                      />
                      {maxPayable !== null && (
                        <p className="text-xs text-muted-foreground font-medium">
                          {duePreview && duePreview.due - duePreview.paidBefore > 0
                            ? `Due now: ${formatCurrency(round2(duePreview.due - duePreview.paidBefore))} · `
                            : ''}
                          Max: {formatCurrency(maxPayable)}
                          {statusPreview && (
                            <> · Saves as <span className={cn("font-bold", statusPreview === "paid" ? "text-emerald-600" : "text-blue-600")}>{statusPreview === "paid" ? "Paid" : "Partial"}</span></>
                          )}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5 focus-within:text-primary transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Payment Date</label>
                      <Input
                        type="date"
                        max={istToday()}
                        value={formData.paid_date}
                        onChange={e => setFormData(p => ({ ...p, paid_date: e.target.value }))}
                        className="h-11 rounded-xl shadow-sm border-border/60 font-medium"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 focus-within:text-primary transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Payment Method</label>
                      <Select value={formData.payment_method} onValueChange={val => setFormData(p => ({ ...p, payment_method: val as PaymentMethod }))}>
                        <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium capitalize">
                          <SelectValue placeholder="Method" />
                        </SelectTrigger>
                        <SelectContent className="rounded-xl shadow-xl border-border/50">
                          <SelectItem value="cash">Cash</SelectItem>
                          <SelectItem value="upi">UPI / Online</SelectItem>
                          <SelectItem value="bank_transfer">Bank Transfer</SelectItem>
                          <SelectItem value="cheque">Cheque</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5 focus-within:text-primary transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Receipt Number</label>
                      <Input
                        value={formData.receipt_number}
                        onChange={e => setFormData(p => ({ ...p, receipt_number: e.target.value }))}
                        placeholder={editingFeePayment ? "Keep current" : "Leave blank to auto-generate"}
                        className="h-11 rounded-xl shadow-sm border-border/60 font-medium font-mono text-sm"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5 focus-within:text-primary transition-colors">
                    <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Remarks (Optional)</label>
                    <Input
                      value={formData.remarks}
                      onChange={e => setFormData(p => ({ ...p, remarks: e.target.value }))}
                      placeholder="Any additional notes..."
                      className="h-11 rounded-xl shadow-sm border-border/60 font-medium"
                    />
                  </div>
                </div>

                <div className="p-6 bg-muted/20 border-t border-border/50 flex justify-end gap-3 rounded-b-[2rem]">
                  <Button
                    variant="outline"
                    onClick={() => setIsSubmitModalOpen(false)}
                    disabled={isSaving}
                    className="h-12 px-6 rounded-xl font-bold border-border/60 shadow-sm hover:bg-muted"
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={handleSaveFee}
                    disabled={isSaving}
                    className="h-12 px-8 rounded-xl font-bold bg-primary hover:bg-primary/90 text-primary-foreground shadow-lg shadow-primary/20 transition-all active:scale-95"
                  >
                    {isSaving ? <Loader2 className="h-5 w-5 animate-spin" /> : editingFeePayment ? 'Update Record' : 'Create Record'}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            {/* Premium Create / Edit Fee Structure Dialog */}
            <Dialog open={isStructureModalOpen} onOpenChange={setIsStructureModalOpen}>
              <DialogContent className="sm:max-w-xl p-0 border-0 shadow-2xl overflow-hidden rounded-[2rem] bg-white dark:bg-zinc-950">
                <div className="bg-gradient-to-br from-purple-600/10 to-transparent p-6 border-b border-border/50 relative">
                  <div className="absolute right-0 top-0 p-6 opacity-5 pointer-events-none">
                    <ShieldCheck className="w-32 h-32" />
                  </div>
                  <DialogHeader className="relative z-10">
                    <DialogTitle className="text-2xl font-black tracking-tight flex items-center gap-2">
                      <div className="bg-purple-600 text-white p-2 rounded-xl shadow-md border border-purple-500/20">
                        {editingStructure ? <Edit3 className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
                      </div>
                      {editingStructure ? "Edit Fee Structure" : "New Fee Structure"}
                    </DialogTitle>
                    <div className="text-sm font-medium text-muted-foreground mt-2">
                      {editingStructure ? "Update an existing fee policy." : "Define standard fee policies for consistent billing."}
                    </div>
                  </DialogHeader>
                </div>

                <div className="p-6 space-y-5 bg-background relative z-10 max-h-[70vh] overflow-y-auto custom-scrollbar">
                  {formError && (
                    <div className="p-4 rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-600 dark:text-red-400 text-sm font-bold flex items-center gap-2">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      {formError}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Structure Name <span className="text-red-500">*</span></label>
                      <Input
                        value={structFormData.name}
                        onChange={e => setStructFormData(p => ({ ...p, name: e.target.value }))}
                        placeholder="e.g. Standard Tuition Term 1"
                        className="h-11 rounded-xl shadow-sm border-border/60 font-medium"
                      />
                    </div>

                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Target Class</label>
                      <Select value={structFormData.class_id || 'all'} onValueChange={val => setStructFormData(p => ({ ...p, class_id: val === 'all' ? "" : val }))}>
                        <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium">
                          <SelectValue placeholder="All Classes" />
                        </SelectTrigger>
                        <SelectContent className="rounded-xl shadow-xl border-border/50 max-h-56">
                          <SelectItem value="all">All Classes</SelectItem>
                          {classes.map(c => <SelectItem key={c.id} value={c.id}>{c.name} {c.section}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Fee Type <span className="text-red-500">*</span></label>
                      <Select value={structFormData.fee_type} onValueChange={val => setStructFormData(p => ({ ...p, fee_type: val as FeeType }))}>
                        <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium capitalize">
                          <SelectValue placeholder="Select type" />
                        </SelectTrigger>
                        <SelectContent className="rounded-xl shadow-xl border-border/50">
                          <SelectItem value="tuition">Tuition Fee</SelectItem>
                          <SelectItem value="admission">Admission Fee</SelectItem>
                          <SelectItem value="transport">Transport</SelectItem>
                          <SelectItem value="library">Library</SelectItem>
                          <SelectItem value="exam">Exam Fee</SelectItem>
                          <SelectItem value="hostel">Hostel Fee</SelectItem>
                          <SelectItem value="lab">Lab Fee</SelectItem>
                          <SelectItem value="other">Other</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
                        Base Amount (₹){isRecurring(structFormData.frequency) ? ` ${PER_PERIOD[structFormData.frequency]}` : ''} <span className="text-red-500">*</span>
                      </label>
                      <Input
                        type="number"
                        min={0.01}
                        step={0.01}
                        value={structFormData.amount}
                        onChange={e => setStructFormData(p => ({ ...p, amount: e.target.value }))}
                        placeholder="0.00"
                        className="h-11 rounded-xl shadow-sm border-border/60 font-bold text-lg"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Frequency <span className="text-red-500">*</span></label>
                      <Select value={structFormData.frequency} onValueChange={val => setStructFormData(p => ({ ...p, frequency: val }))}>
                        <SelectTrigger className="h-11 rounded-xl shadow-sm border-border/60 font-medium capitalize">
                          <SelectValue placeholder="Select frequency" />
                        </SelectTrigger>
                        <SelectContent className="rounded-xl shadow-xl border-border/50">
                          <SelectItem value="one_time">One-Time</SelectItem>
                          <SelectItem value="monthly">Monthly</SelectItem>
                          <SelectItem value="quarterly">Quarterly</SelectItem>
                          <SelectItem value="half_yearly">Half-Yearly</SelectItem>
                          <SelectItem value="yearly">Yearly</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Default Due Date</label>
                      <Input
                        type="date"
                        value={structFormData.due_date}
                        onChange={e => setStructFormData(p => ({ ...p, due_date: e.target.value }))}
                        className="h-11 rounded-xl shadow-sm border-border/60 font-medium"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5 flex flex-col justify-center">
                      <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-3">Settings</label>
                      <div className="flex items-center gap-2 border border-border/50 p-3.5 rounded-xl bg-muted/20">
                        <Switch
                          checked={structFormData.installments_allowed}
                          onCheckedChange={c => setStructFormData(p => ({ ...p, installments_allowed: c }))}
                        />
                        <label className="text-sm font-medium">Allow Installments</label>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5 focus-within:text-purple-600 transition-colors">
                    <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Description (Optional)</label>
                    <Input
                      value={structFormData.description}
                      onChange={e => setStructFormData(p => ({ ...p, description: e.target.value }))}
                      placeholder="Terms or additional details..."
                      className="h-11 rounded-xl shadow-sm border-border/60 font-medium"
                    />
                  </div>
                </div>

                <div className="p-6 bg-muted/20 border-t border-border/50 flex justify-end gap-3 rounded-b-[2rem]">
                  <Button
                    variant="outline"
                    onClick={() => setIsStructureModalOpen(false)}
                    disabled={isSaving}
                    className="h-12 px-6 rounded-xl font-bold border-border/60 shadow-sm hover:bg-muted"
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={handleSaveStructure}
                    disabled={isSaving}
                    className="h-12 px-8 rounded-xl font-bold bg-purple-600 hover:bg-purple-700 text-white shadow-lg shadow-purple-600/20 transition-all active:scale-95"
                  >
                    {isSaving ? <Loader2 className="h-5 w-5 animate-spin" /> : editingStructure ? 'Update Structure' : 'Create Structure'}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </>
        )}
      </div>
    </DashboardLayout >
  );
}
