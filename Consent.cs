using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;

sealed class Consent : Form {
    sealed class Request : IWin32Window {
        public long owner { get; set; }
        public string page { get; set; }
        public string origin { get; set; }
        public string method { get; set; }
        public string path { get; set; }
        public string kind { get; set; }
        public IntPtr Handle { get { return new IntPtr(owner); } }
    }

    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr handle);
    [DllImport("user32.dll")] static extern bool EnableWindow(IntPtr handle, bool enabled);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main() {
        try {
            var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true));
            var request = new JavaScriptSerializer().Deserialize<Request>(input.ReadToEnd());
            if (request == null || !IsWindow(request.Handle) || String.IsNullOrEmpty(request.page)) return 0;
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            using (var form = new Consent(request)) {
                bool alreadyDisabled = EnableWindow(request.Handle, false);
                try {
                    return form.ShowDialog(request) == DialogResult.OK && IsWindow(request.Handle) ? form.choice : 0;
                } finally {
                    if (!alreadyDisabled) EnableWindow(request.Handle, true);
                }
            }
        } catch { return 0; }
    }

    int choice;
    int top = 16;
    const int WidthInside = 440;
    readonly Font bold = new Font("Segoe UI", 10, FontStyle.Bold);

    static string Safe(string text) {
        text = Regex.Replace((text ?? "").Split('?', '#')[0], @"[\p{Cc}\p{Cf}]", "");
        return text.Length > 100 ? text.Substring(0, 96) + "..." : text;
    }

    void Line(string text, Font style, int below) {
        var label = new Label { Text = text, Font = style, UseMnemonic = false, AutoSize = true,
            Left = 20, Top = top, MaximumSize = new Size(WidthInside, 0) };
        Controls.Add(label);
        top = label.Bottom + below;
    }

    void ActionRow(string title, string detail, int answer) {
        var button = new Button { Left = 20, Top = top, Width = WidthInside, Height = 64,
            Text = title + "\n" + detail, TextAlign = ContentAlignment.MiddleLeft,
            Padding = new Padding(10, 0, 8, 0), UseVisualStyleBackColor = true, AccessibleName = title,
            AccessibleDescription = detail };
        button.Click += delegate { choice = answer; DialogResult = DialogResult.OK; };
        Controls.Add(button);
        top = button.Bottom + 6;
    }

    Consent(Request r) {
        Text = "MDeskApp";
        Font = new Font("Segoe UI", 10);
        ShowIcon = ShowInTaskbar = MaximizeBox = MinimizeBox = false;
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        BackColor = SystemColors.Window;
        ForeColor = SystemColors.WindowText;
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        bool file = r.kind == "file";
        string origin = r.origin ?? "";
        if ((!file || origin != "") && !Regex.IsMatch(origin, @"\A(?:https?|wss?)://[a-zA-Z0-9._:\[\]-]{1,270}\z"))
            throw new InvalidDataException();
        string heading = "Allow an external request?";
        string risk = "wants to contact this site. The site could receive information from this page.";
        switch (r.kind) {
            case "file":
                heading = "Allow this page to open?";
                risk = "or its scripts may connect to other sites and send or receive data without another prompt.";
                break;
            case "script":
                heading = "Allow an external script?";
                risk = "wants to load code from this site. The code could read or change what you enter on this page.";
                break;
            case "upload":
                heading = "Allow data to be sent?";
                risk = "wants to send data to this site. This could include private information or files.";
                break;
            case "document":
                heading = "Allow an external page?";
                risk = "wants to open this site. It could receive information you enter.";
                break;
            case "image": case "style": case "font":
                risk = "wants to load a resource from this site. The site could track this visit.";
                break;
            case "request": break;
            default: throw new InvalidDataException();
        }
        Line(heading, new Font("Segoe UI", 15, FontStyle.Bold), 8);
        Line(Safe(r.page) + " " + risk, Font, 12);
        if (origin != "") Line(origin, bold, 3);
        if (!file) Line(Safe(r.method) + " " + Safe(r.path), Font, 16);
        Line("Allow access", bold, 8);
        ActionRow("Allow once", (file ? "Open this page" : r.kind == "script" ? "Load this script" : "Allow this request") + " once. Ask again next time.", 71);
        if (!file) {
            ActionRow("Remember this request", r.kind == "script" && r.method == "GET"
                ? "Allow this script at this URL until you close the app."
                : "Allow this URL, method and type until exit, even if the data sent changes.", 72);
            ActionRow("Remember this source", "Allow everything sent to or loaded from this site, including uploads, until exit.", 73);
        }
        top += 10;
        var deny = new Button { Text = "Deny", Left = 370, Top = top, Width = 90, Height = 34,
            DialogResult = DialogResult.Cancel, UseVisualStyleBackColor = true };
        Controls.Add(deny);
        AcceptButton = CancelButton = deny;
        ActiveControl = deny;
        top += 7;
        Line(file ? "Applies to this load only." : "Permissions expire when the app closes.", Font, 0);
        ClientSize = new Size(480, deny.Bottom + 20);
    }
}
