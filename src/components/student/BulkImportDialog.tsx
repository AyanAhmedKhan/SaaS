import { useState, useCallback, useEffect } from "react";
import { UploadCloud, FileSpreadsheet, AlertCircle, Loader2, CheckCircle2, X, AlertTriangle } from "lucide-react";
import { useDropzone, type FileRejection } from "react-dropzone";
import * as Papa from "papaparse";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
    DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { bulkCreateStudents, getClasses, type BulkCredentialRow } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { CredentialsDialog } from "@/components/student/CredentialsDialog";
import type { Class as ClassType } from "@/types";

interface BulkImportDialogProps {
    onSuccess: () => void;
}

interface ParsedStudent {
    /** Line in the spreadsheet (line 1 = headers), used in error messages */
    _line: number;
    name: string;
    email: string;
    roll_number: string;
    class?: string;
    admission_date?: string;
    date_of_birth?: string;
    gender?: string;
    address?: string;
    phone?: string;
    blood_group?: string;
    parent_name?: string;
    parent_email?: string;
    parent_phone?: string;
}

type Field = Exclude<keyof ParsedStudent, "_line">;

/** Header names people actually use in spreadsheets → our fields (headers are normalised first). */
const HEADER_ALIASES: Record<string, Field> = {
    name: "name", student_name: "name", full_name: "name", student: "name",
    email: "email", email_id: "email", student_email: "email", e_mail: "email", mail: "email",
    roll_number: "roll_number", roll_no: "roll_number", rollno: "roll_number", roll: "roll_number", roll_num: "roll_number",
    class: "class", class_name: "class", class_section: "class", batch: "class", class_id: "class", course: "class",
    gender: "gender", sex: "gender",
    date_of_birth: "date_of_birth", dob: "date_of_birth", birth_date: "date_of_birth", birthdate: "date_of_birth",
    admission_date: "admission_date", date_of_admission: "admission_date", doa: "admission_date",
    phone: "phone", mobile: "phone", mobile_no: "phone", mobile_number: "phone", phone_number: "phone", phone_no: "phone",
    student_phone: "phone", student_mobile: "phone", contact: "phone", contact_no: "phone",
    blood_group: "blood_group", blood: "blood_group",
    address: "address",
    parent_name: "parent_name", father_name: "parent_name", fathers_name: "parent_name", guardian_name: "parent_name",
    father: "parent_name", parent: "parent_name",
    parent_email: "parent_email", father_email: "parent_email", fathers_email: "parent_email", guardian_email: "parent_email",
    parent_phone: "parent_phone", parent_mobile: "parent_phone", father_phone: "parent_phone", father_mobile: "parent_phone",
    fathers_mobile: "parent_phone", fathers_phone: "parent_phone", guardian_phone: "parent_phone", guardian_mobile: "parent_phone",
};

/** "Father's Name" → "fathers_name", "Roll No." → "roll_no", strips Excel's BOM */
const normaliseHeader = (h: string) =>
    h.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

export function BulkImportDialog({ onSuccess }: BulkImportDialogProps) {
    const [open, setOpen] = useState(false);
    const [file, setFile] = useState<File | null>(null);
    const [parsedData, setParsedData] = useState<ParsedStudent[]>([]);
    const [skipped, setSkipped] = useState<{ line: number; reason: string }[]>([]);
    const [unknownHeaders, setUnknownHeaders] = useState<string[]>([]);
    const [isParsing, setIsParsing] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [importErrors, setImportErrors] = useState<{ row: number; error: string }[]>([]);
    const [createLogins, setCreateLogins] = useState(true);
    const [credentials, setCredentials] = useState<BulkCredentialRow[] | null>(null);
    const [classes, setClasses] = useState<ClassType[]>([]);
    const { toast } = useToast();

    useEffect(() => {
        if (!open) return;
        getClasses().then(res => {
            if (res.success && res.data) setClasses((res.data as { classes: ClassType[] }).classes || []);
        }).catch(() => setClasses([]));
    }, [open]);

    const classLabel = (c: ClassType) => `${c.name} ${c.section}`.trim();

    const parseFile = useCallback((file: File) => {
        setIsParsing(true);
        setImportErrors([]);
        setSkipped([]);
        Papa.parse<Record<string, string>>(file, {
            header: true,
            skipEmptyLines: false, // keep line numbers aligned with the spreadsheet
            transformHeader: normaliseHeader,
            complete: (results) => {
                const headers = results.meta.fields || [];
                setUnknownHeaders(headers.filter(h => h && !HEADER_ALIASES[h]));

                const rows: ParsedStudent[] = [];
                const skip: { line: number; reason: string }[] = [];
                results.data.forEach((raw, i) => {
                    const line = i + 2; // line 1 is the header row
                    const row = { _line: line } as ParsedStudent;
                    for (const [key, value] of Object.entries(raw)) {
                        const field = HEADER_ALIASES[key];
                        const v = String(value ?? "").trim();
                        if (field && v && !row[field]) (row as unknown as Record<string, string>)[field] = v;
                    }
                    const hasAnything = Object.keys(row).length > 1;
                    if (!hasAnything) return; // blank line
                    const missing = (["name", "email", "roll_number"] as const).filter(f => !row[f]);
                    if (missing.length) {
                        skip.push({ line, reason: `missing ${missing.map(m => m.replace("_", " ")).join(", ")}` });
                        return;
                    }
                    rows.push(row);
                });

                setParsedData(rows);
                setSkipped(skip);
                setIsParsing(false);
                if (rows.length === 0 && skip.length === 0) {
                    toast({ title: "No students found", description: "The file is empty or the header row is missing. Use the template.", variant: "destructive" });
                }
            },
            error: (error: Error) => {
                toast({ title: "Couldn't read the file", description: error.message, variant: "destructive" });
                setIsParsing(false);
            }
        });
    }, [toast]);

    const onDrop = useCallback((acceptedFiles: File[], rejected: FileRejection[]) => {
        if (acceptedFiles.length > 0) {
            setFile(acceptedFiles[0]);
            parseFile(acceptedFiles[0]);
        } else if (rejected.length > 0) {
            toast({ title: "Please upload a .csv file", description: "In Excel: File → Save As → CSV (Comma delimited).", variant: "destructive" });
        }
    }, [parseFile, toast]);

    const { getRootProps, getInputProps, isDragActive } = useDropzone({
        onDrop,
        // Windows often labels .csv files as an Excel type
        accept: {
            "text/csv": [".csv"],
            "application/vnd.ms-excel": [".csv"],
            "text/plain": [".csv"],
            "application/csv": [".csv"],
        },
        maxFiles: 1
    });

    const handleReset = () => {
        setFile(null);
        setParsedData([]);
        setSkipped([]);
        setUnknownHeaders([]);
        setImportErrors([]);
    };

    const handleImport = async () => {
        if (parsedData.length === 0) return;
        setIsSubmitting(true);
        setImportErrors([]);

        try {
            const res = await bulkCreateStudents({ students: parsedData as unknown as Record<string, unknown>[], create_logins: createLogins });
            if (res.success) {
                toast({ title: "Import finished", description: res.data?.message || "Students imported." });
                if (res.data?.credentials?.length) setCredentials(res.data.credentials);
                onSuccess();
                if (res.data?.errors && res.data.errors.length > 0) {
                    // Keep the dialog open to show which lines were not imported
                    setImportErrors(res.data.errors);
                    setParsedData([]);
                } else {
                    setOpen(false);
                    handleReset();
                }
            }
        } catch (err: unknown) {
            const e = err as { errorData?: { errors?: { row: number; error: string }[] }; message?: string };
            if (e.errorData?.errors) {
                setImportErrors(e.errorData.errors);
                toast({ title: "Nothing was imported", description: "See the list of problems below.", variant: "destructive" });
            } else {
                toast({ title: "Import failed", description: e.message || "An unexpected error occurred", variant: "destructive" });
            }
        } finally {
            setIsSubmitting(false);
        }
    };

    const downloadTemplate = () => {
        const sampleClass = classes[0] ? classLabel(classes[0]) : "10th A";
        const rows = [
            ["name", "roll_number", "class", "email", "date_of_birth", "gender", "phone", "father_name", "parent_email", "parent_phone", "address", "admission_date", "blood_group"],
            ["Rahul Kumar", "101", sampleClass, "rahul.kumar@gmail.com", "15-08-2010", "Male", "9876543210", "Suresh Kumar", "suresh.kumar@gmail.com", "9876500000", "Main Road", "01-04-2026", "O+"],
            ["Priya Sharma", "102", sampleClass, "priya.sharma@gmail.com", "02-11-2010", "Female", "", "Ramesh Sharma", "", "9876511111", "", "", ""],
        ];
        // BOM so Excel opens it as UTF-8 (Hindi names etc.)
        const csv = "﻿" + rows.map(r => r.map(v => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")).join("\r\n");
        const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" }));
        const link = Object.assign(document.createElement("a"), { href: url, download: "student_import_template.csv" });
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    const knownClasses = new Set(classes.map(c => classLabel(c).toLowerCase().replace(/[\s\-_/]+/g, " ")));
    const unknownClassLines = classes.length
        ? parsedData.filter(r => r.class && !knownClasses.has(r.class.toLowerCase().replace(/[\s\-_/]+/g, " "))
            && !classes.some(c => c.id === r.class || c.name.toLowerCase() === r.class!.toLowerCase().trim()))
        : [];

    return (
        <>
        <CredentialsDialog open={!!credentials} onOpenChange={(o) => { if (!o) setCredentials(null); }} bulk={credentials} />
        <Dialog open={open} onOpenChange={(val) => {
            if (!val) handleReset();
            setOpen(val);
        }}>
            <DialogTrigger asChild>
                <Button variant="outline" className="shrink-0 rounded-xl shadow-sm">
                    <UploadCloud className="h-4 w-4 mr-2" />
                    Bulk Import
                </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-[640px] max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>Import Students from a spreadsheet</DialogTitle>
                    <DialogDescription>
                        Fill the template in Excel or Google Sheets, save it as <span className="font-medium">CSV</span>, and upload it here.
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-4 py-2">
                    <div className="bg-muted/50 p-3 rounded-lg border border-border/50 space-y-2">
                        <div className="flex justify-between items-center gap-3">
                            <div className="flex items-center gap-2">
                                <FileSpreadsheet className="h-5 w-5 text-emerald-600 shrink-0" />
                                <div className="text-sm">
                                    <p className="font-medium">Step 1: download the template</p>
                                    <p className="text-muted-foreground text-xs">Required: name, roll_number, email. Dates as DD-MM-YYYY.</p>
                                </div>
                            </div>
                            <Button variant="secondary" size="sm" onClick={downloadTemplate}>Download template</Button>
                        </div>
                        <ul className="text-xs text-muted-foreground list-disc pl-5 space-y-0.5">
                            <li><span className="font-medium">class</span> must match a class in the app{classes.length ? <>: {classes.map(classLabel).join(", ")}</> : " (create classes first)"}.</li>
                            <li><span className="font-medium">email</span> is the student's login ID; <span className="font-medium">date_of_birth</span> and <span className="font-medium">father_name</span> make the first password.</li>
                            <li>In Excel use File → Save As → <span className="font-medium">CSV (Comma delimited)</span>.</li>
                        </ul>
                    </div>

                    {!file ? (
                        <div
                            {...getRootProps()}
                            className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${isDragActive ? 'border-primary bg-primary/5' : 'border-border hover:border-sidebar-foreground/30 hover:bg-muted/30'}`}
                        >
                            <input {...getInputProps()} />
                            <div className="flex flex-col items-center gap-2 text-muted-foreground">
                                <UploadCloud className="h-8 w-8 mb-2 text-primary" />
                                <p className="text-sm font-medium text-foreground">Step 2: click or drag your CSV file here</p>
                                <p className="text-xs">Only .csv files</p>
                            </div>
                        </div>
                    ) : (
                        <div className="space-y-3">
                            <div className="flex justify-between items-center p-3 border rounded-lg bg-background">
                                <div className="flex items-center gap-3">
                                    <div className="p-2 bg-primary/10 rounded-md">
                                        <FileSpreadsheet className="h-4 w-4 text-primary" />
                                    </div>
                                    <div>
                                        <p className="text-sm font-medium">{file.name}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {isParsing ? "Reading..." : `${parsedData.length} student${parsedData.length === 1 ? "" : "s"} ready${skipped.length ? `, ${skipped.length} line${skipped.length === 1 ? "" : "s"} skipped` : ""}`}
                                        </p>
                                    </div>
                                </div>
                                <Button variant="ghost" size="icon" onClick={handleReset} disabled={isSubmitting} aria-label="Remove file">
                                    <X className="h-4 w-4" />
                                </Button>
                            </div>

                            {parsedData.length > 0 && importErrors.length === 0 && (
                                <div className="rounded-lg border overflow-x-auto">
                                    <table className="w-full text-xs">
                                        <thead className="bg-muted">
                                            <tr className="text-left">{["Line", "Name", "Roll", "Class", "Email", "DOB", "Father"].map(h => <th key={h} className="px-2 py-1.5 font-medium">{h}</th>)}</tr>
                                        </thead>
                                        <tbody>
                                            {parsedData.slice(0, 5).map(r => (
                                                <tr key={r._line} className="border-t">
                                                    <td className="px-2 py-1 text-muted-foreground">{r._line}</td>
                                                    <td className="px-2 py-1">{r.name}</td>
                                                    <td className="px-2 py-1">{r.roll_number}</td>
                                                    <td className="px-2 py-1">{r.class || <span className="text-amber-600">none</span>}</td>
                                                    <td className="px-2 py-1">{r.email}</td>
                                                    <td className="px-2 py-1">{r.date_of_birth || "-"}</td>
                                                    <td className="px-2 py-1">{r.parent_name || "-"}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                    {parsedData.length > 5 && <p className="px-2 py-1 text-[11px] text-muted-foreground border-t">…and {parsedData.length - 5} more</p>}
                                </div>
                            )}

                            {(skipped.length > 0 || unknownHeaders.length > 0 || unknownClassLines.length > 0) && importErrors.length === 0 && (
                                <div className="bg-amber-500/10 text-amber-700 dark:text-amber-400 p-3 rounded-lg text-xs space-y-1 max-h-[140px] overflow-y-auto">
                                    <div className="flex items-center gap-2 font-medium text-sm"><AlertTriangle className="h-4 w-4" /> Check before importing</div>
                                    {skipped.map(s => <p key={`s${s.line}`}>Line {s.line}: {s.reason} (will be skipped)</p>)}
                                    {unknownClassLines.map(r => <p key={`c${r._line}`}>Line {r._line}: class "{r.class}" not found (will be skipped)</p>)}
                                    {unknownHeaders.length > 0 && <p>Ignored columns: {unknownHeaders.join(", ")}</p>}
                                </div>
                            )}

                            {parsedData.length > 0 && importErrors.length === 0 && skipped.length === 0 && unknownClassLines.length === 0 && (
                                <div className="bg-emerald-500/10 text-emerald-600 p-3 rounded-lg text-sm flex items-start gap-2">
                                    <CheckCircle2 className="h-4 w-4 mt-0.5" />
                                    <p>Ready to import {parsedData.length} student{parsedData.length === 1 ? "" : "s"}.</p>
                                </div>
                            )}

                            {importErrors.length > 0 && (
                                <div className="bg-destructive/10 text-destructive p-3 rounded-lg text-sm space-y-2 max-h-[180px] overflow-y-auto">
                                    <div className="flex items-center gap-2 font-medium">
                                        <AlertCircle className="h-4 w-4" />
                                        <span>Not imported ({importErrors.length})</span>
                                    </div>
                                    <ul className="list-disc pl-6 text-xs space-y-1">
                                        {importErrors.map((err, i) => (
                                            <li key={i}>Line {err.row}: {err.error}</li>
                                        ))}
                                    </ul>
                                    <p className="text-xs">The other students were imported. Fix these lines and upload a file with only them.</p>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
                    <div>
                        <Label htmlFor="bulk-create-logins" className="text-sm font-medium">Create logins</Label>
                        <p className="text-xs text-muted-foreground">First password = first name + date of birth (DDMMYYYY), e.g. rahul15082010. You can download the list after importing.</p>
                    </div>
                    <Switch id="bulk-create-logins" checked={createLogins} onCheckedChange={setCreateLogins} />
                </div>

                <DialogFooter>
                    <Button variant="outline" onClick={() => setOpen(false)} disabled={isSubmitting}>{importErrors.length > 0 ? "Close" : "Cancel"}</Button>
                    {importErrors.length > 0 ? (
                        <Button onClick={handleReset}>Upload another file</Button>
                    ) : (
                        <Button disabled={!file || parsedData.length === 0 || isSubmitting} onClick={handleImport}>
                            {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            Import {parsedData.length || ""} Students
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
        </>
    );
}
