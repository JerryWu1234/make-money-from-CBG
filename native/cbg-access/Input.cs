// Windows 11 x64, .NET Framework 4.8 / C# 5. Reads the same bounded commands as Input.m.
// No generic coordinates, arbitrary keys, navigation URLs or scripts are accepted.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string, object>;
using Point = System.Windows.Point;

internal static class Input {
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct Packet {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public int x;
        [FieldOffset(12)] public int y;
        [FieldOffset(16)] public int wheel;
        [FieldOffset(20)] public uint mouseFlags;
        [FieldOffset(32)] public IntPtr mouseTag;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(10)] public ushort scan;
        [FieldOffset(12)] public uint keyFlags;
        [FieldOffset(24)] public IntPtr keyTag;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Pixel { public int x, y; }
    delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Pixel point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint rights);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder name, uint size, out uint needed);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Packet[] events, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SetWindowsHookEx(int kind, Hook hook, IntPtr module, uint threadId);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

    static readonly IntPtr marker = new IntPtr(BitConverter.ToInt64(Guid.NewGuid().ToByteArray(), 0) | 1);
    static readonly Hook mouse = (code, msg, data) => Observe(code, msg, data, 24);
    static readonly Hook keyboard = (code, msg, data) => Observe(code, msg, data, 16);
    static readonly object gate = new object(), output = new object();
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static readonly ManualResetEvent started = new ManualResetEvent(false);
    static JavaScriptSerializer Json { get { return new JavaScriptSerializer { MaxJsonLength = 524288, RecursionLimit = 32 }; } }
    static volatile bool watching, active, interrupted;
    static bool stopped = true;
    static long generation = -1, stopEpoch = -1, highest, leaseDeadline, progressDeadline, pulse;
    static string instance, session, credited;
    static Map lease;
    static IntPtr window;
    static int executing;
    static long Now { get { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); } }
    static long Mono { get { return clock.ElapsedMilliseconds; } }

    static void Require(bool valid, string reason) { if (!valid) throw new InvalidOperationException(reason); }
    static object Get(Map m, string k) { object v; return m != null && m.TryGetValue(k, out v) ? v : null; }
    static string Text(Map m, string k) { return Get(m,k) as string ?? ""; }
    static Map Child(Map m, string k) { return Get(m,k) as Map; }
    static bool Yes(Map m, string k) { return true.Equals(Get(m,k)); }
    static double Number(Map m, string k) {
        object n = Get(m,k);
        Require(n is int || n is long || n is decimal || n is double,"invalid-number");
        double d=Convert.ToDouble(n, CultureInfo.InvariantCulture);
        Require(!Double.IsNaN(d) && !Double.IsInfinity(d),"invalid-number");
        return d;
    }
    static long Integer(Map m, string k) {
        double d=Number(m,k);
        Require(d>=0 && d<=9007199254740991 && Math.Truncate(d)==d,"invalid-integer");
        return (long)d;
    }
    static string Id(Map m, string k) {
        string id=Text(m,k);
        Require(Regex.IsMatch(id, @"^[a-zA-Z0-9_-]{1,100}\z"),"invalid-identifier");
        return id;
    }
    static void Reply(object body) {
        lock(output) { Console.WriteLine(new JavaScriptSerializer().Serialize(body)); Console.Out.Flush(); }
    }

    // No input content is read or recorded. Keep the low-level hook thread free of I/O and UIA.
    static IntPtr Observe(int code, IntPtr message, IntPtr data, int offset) {
        if (code >= 0 && active && Marshal.ReadIntPtr(data, offset) != marker) interrupted=true;
        return CallNextHookEx(IntPtr.Zero,code,message,data);
    }
    static void MonitorLoop() {
        IntPtr module=GetModuleHandle(null);
        if (SetWindowsHookEx(14,mouse,module,0)==IntPtr.Zero ||
            SetWindowsHookEx(13,keyboard,module,0)==IntPtr.Zero) { started.Set(); return; }
        using(var timer = new System.Windows.Forms.Timer { Interval=100 }) {
            timer.Tick += delegate { Interlocked.Exchange(ref pulse,Mono); };
            timer.Start();
            Interlocked.Exchange(ref pulse,Mono);
            watching=true;
            started.Set();
            try { Application.Run(); } finally { watching=false; }
        }
    }
    static bool MonitorAlive() { return watching && Mono - Interlocked.Read(ref pulse)<1000; }
    static bool Unlocked() {
        var desktop=OpenInputDesktop(0,false,1);
        if (desktop==IntPtr.Zero) return false;
        try {
            var name=new StringBuilder(256);
            uint size;
            return GetUserObjectInformation(desktop,2,name,512,out size) &&
                String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
        } finally { CloseDesktop(desktop); }
    }
    static int Pid(IntPtr hwnd) { int pid; GetWindowThreadProcessId(hwnd,out pid); return pid; }
    static bool Chrome(IntPtr hwnd) {
        try {
            if(hwnd==IntPtr.Zero) return false;
            using(var p=Process.GetProcessById(Pid(hwnd))) {
                string file=p.MainModule.FileName;
                return new[] { "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432" }
                    .Select(Environment.GetEnvironmentVariable).Where(x=>!String.IsNullOrEmpty(x))
                    .Any(x=>String.Equals(file,Path.Combine(x,@"Google\Chrome\Application\chrome.exe"),StringComparison.OrdinalIgnoreCase));
            }
        } catch { return false; }
    }
    static object Permissions() {
        bool available;
        try { available=AutomationElement.RootElement != null; } catch { available=false; }
        return new { accessibility=available, inputMonitoring=watching, inputMonitorActive=MonitorAlive(),
            locked=!Unlocked(), frontmostChrome=Chrome(GetForegroundWindow()), displayAvailable=GetSystemMetrics(80)>0 };
    }
    static string Failure() {
        if(stopped || !active || interrupted) return "input-stopped-or-user-preempted";
        if(Mono>=leaseDeadline || Mono>=progressDeadline || Now>=Integer(lease,"expiresAt") ||
           Now>=Integer(lease,"progressExpiresAt")) return "native-workflow-activity-expired";
        if(!MonitorAlive()) return "input-monitoring-not-active";
        if(!Unlocked()) return "screen-locked-or-session-unavailable";
        if(window!=GetForegroundWindow() || !Chrome(window)) return "chrome-not-foreground";
        return null;
    }
    static void Stop(string reason) {
        var old=lease;
        stopped=true; active=false; lease=null; credited=null;
        if (old!=null && reason!=null) {
            var msg=new Map(old);
            msg["kind"]="activity-invalidated"; msg["reason"]=reason;
            msg["hostGeneration"]=generation; msg["hostInstanceEpoch"]=instance;
            Reply(msg);
        }
    }
    static void Watchdog(object unused) {
        lock(gate) {
            if(!active) return;
            string error=Failure();
            if(error!=null) Stop(error);
        }
    }
    static void Authority(Map req, Map data) {
        Require(!stopped && Id(req,"hostInstanceEpoch")==instance && Integer(req,"hostGeneration")==generation &&
            Id(data,"browserSessionEpoch")==session && Integer(data,"stopEpoch")==stopEpoch,"stale-native-dispatch-generation");
    }
    static void Same(Map a) {
        Require(active && lease!=null && Id(a,"activityId")==Text(lease,"activityId") &&
            Integer(a,"authorizationEpoch")==highest && Text(a,"browserSessionEpoch")==session &&
            Integer(a,"stopEpoch")==stopEpoch,"native-activity-mismatch");
        string error=Failure();
        Require(error==null,error);
    }
    static void Activity(Map request, string command, string id) {
        var a=Child(request,"activity");
        Authority(request,a);
        string activityId=Id(a,"activityId");
        long epoch=Integer(a,"authorizationEpoch");
        if(command=="activity-end") {
            Same(a);
            active=false; lease=null; credited=null;
        } else {
            long now=Now, time=Mono, ttl=Integer(a,"expiresAt")-now, progress=Integer(a,"progressExpiresAt")-now;
            long seq=Integer(a,"progressSequence");
            Require(ttl>0 && ttl<=15000 && progress>0 && progress<=180000,"invalid-native-activity");
            if(command=="activity-begin") {
                Require(!active && epoch>highest && seq==0,"stale-or-busy-native-activity");
                highest=epoch; window=GetForegroundWindow(); credited=null;
                interrupted=false; active=true;
                progressDeadline=time+progress;
            } else {
                Require(command=="activity-renew","unsupported-activity-command");
                Same(a);
                long last=Integer(lease,"progressSequence");
                if(seq==last) Require(Integer(a,"progressExpiresAt")==Integer(lease,"progressExpiresAt"),"heartbeat-cannot-extend-progress");
                else {
                    Require(seq==last+1 && Id(a,"progressActionId")==credited,"invalid-native-progress");
                    credited=null; progressDeadline=time+progress;
                }
            }
            lease=a; leaseDeadline=time+ttl;
            Same(a);
        }
        Reply(new { actionId=id, ok=true, activityId, active });
    }

    static string Clean(string value) { return Regex.Replace(value ?? "",@"\s+",""); }
    static string Value(AutomationElement el) {
        object pattern;
        return el.TryGetCurrentPattern(ValuePattern.Pattern,out pattern) ? ((ValuePattern)pattern).Current.Value : "";
    }
    static bool Official(string url) {
        Uri u;
        return Uri.TryCreate(url,UriKind.Absolute,out u) && u.Scheme=="https" && u.IsDefaultPort &&
            u.Host=="xyq.cbg.163.com" && u.UserInfo=="" &&
            !Regex.IsMatch(u.AbsolutePath,"login|pay|order|purchase|account",RegexOptions.IgnoreCase);
    }
    static AutomationElement Parent(AutomationElement el) { return TreeWalker.RawViewWalker.GetParent(el); }
    // Chromium can expose the page URL on the document, or only in the toolbar.
    // Never search the web contents for a lookalike address field.
    static bool MatchesPage(IntPtr hwnd, AutomationElement doc, string url, ref AutomationElement address) {
        string value=Value(doc);
        if(!String.IsNullOrEmpty(value)) return value==url;
        var area=doc.Current.BoundingRectangle;
        var app=AutomationElement.FromHandle(hwnd);
        Rect frame=app.Current.BoundingRectangle;
        if(address==null) {
            double x=area.Left+area.Width/2;
            for(double y=area.Top-8; y>frame.Top && y>=area.Top-260; y-=16) {
                var candidate=AutomationElement.FromPoint(new Point(x,y));
                for(int i=0; i<4 && candidate!=null; i++,candidate=Parent(candidate)) {
                    if(candidate.Current.ControlType!=ControlType.Edit) continue;
                    if(candidate.Current.ClassName=="OmniboxViewViews" ||
                       candidate.Current.Name=="地址栏和搜索栏" || candidate.Current.Name=="Address and search bar") {
                        address=candidate;
                        break;
                    }
                }
                if(address!=null) break;
            }
        }
        if(address==null || address.Current.ProcessId!=Pid(hwnd) || address.Current.IsOffscreen ||
           address.Current.HasKeyboardFocus || address.Current.IsPassword) return false;
        var box=address.Current.BoundingRectangle;
        if(box.IsEmpty || box.Bottom>area.Top || !frame.Contains(box)) return false;
        var el=address;
        for(int n=0;el!=null && n<24;n++,el=Parent(el)) {
            if(el.Current.ControlType==ControlType.Document) return false;
            if(Automation.Compare(el,app)) {
                string shown=Value(address);
                // The extension supplies the full HTTPS URL. Chrome can omit its scheme in the omnibox.
                return shown==url || (url.StartsWith("https://xyq.cbg.163.com/",StringComparison.Ordinal) && shown==url.Substring(8));
            }
        }
        return false;
    }
    static AutomationElement Document(IntPtr hwnd, string url, ref AutomationElement address) {
        var app=AutomationElement.FromHandle(hwnd);
        Rect frame=app.Current.BoundingRectangle;
        Require(!frame.IsEmpty,"native-window-frame-unavailable");
        var el=AutomationElement.FromPoint(new Point(frame.Left+frame.Width/2,frame.Top+frame.Height/2));
        for(int n=0;el!=null && n<48;n++,el=Parent(el)) {
            if(el.Current.ControlType!=ControlType.Document) continue;
            Require(el.Current.ProcessId==Pid(hwnd) && !el.Current.IsOffscreen,"native-page-ax-read-failed");
            Require(MatchesPage(hwnd,el,url,ref address),"native-page-ax-read-failed");
            return el;
        }
        throw new InvalidOperationException("native-page-ax-read-failed");
    }
    static Point MapPoint(Rect area, Map v, Map rect) {
        double width=Number(v,"width"),height=Number(v,"height"),dpr=Number(v,"dpr");
        double x=Number(rect,"x"), y=Number(rect,"y"),w=Number(rect,"width"),h=Number(rect,"height");
        Require(Number(v,"scale")==1 && dpr>=0.5 && dpr<=4 && width>0 && height>0 &&
            w>0 && h>0 && x>=0 && y>=0 && x+w<=width+0.5 && y+h<=height+0.5 &&
            !area.IsEmpty && Math.Abs(area.Width-width*dpr)<=3 && Math.Abs(area.Height-height*dpr)<=3,
            "invalid-coordinate-space");
        var pt=new Point(Math.Round(area.Left+(x+w/2)*dpr),Math.Round(area.Top+(y+h/2)*dpr));
        Require(area.Contains(pt),"invalid-coordinate-space");
        return pt;
    }
    static string Nearby(AutomationElement el, Rect area, int limit) {
        var text=new StringBuilder();
        var queue=new Queue<AutomationElement>();
        queue.Enqueue(el);
        for(int i=0;i<limit && queue.Count>0;i++) {
            var item=queue.Dequeue();
            if(!area.IntersectsWith(item.Current.BoundingRectangle)) continue;
            text.Append(item.Current.Name).Append(" ");
            var walker=TreeWalker.RawViewWalker;
            for(var c=walker.GetFirstChild(item); c!=null && queue.Count<limit-i; c=walker.GetNextSibling(c)) queue.Enqueue(c);
        }
        return Clean(text.ToString());
    }
    static bool RowMatches(Map proof, Rect area, Point pt, List<AutomationElement> ancestors) {
        var hints=Get(proof,"rowHints") as System.Collections.IList;
        var row=Child(proof,"rowRect");
        if(row==null || hints==null || hints.Count<2 || hints.Count>4) return false;
        double dpr=Number(Child(proof,"viewport"),"dpr");
        var bounds=new Rect(area.X+Number(row,"x")*dpr,area.Y+Number(row,"y")*dpr,Number(row,"width")*dpr,Number(row,"height")*dpr);
        if(!bounds.Contains(pt)) return false;
        foreach(var parent in ancestors) {
            var frame=parent.Current.BoundingRectangle;
            if(Math.Abs(frame.Top-bounds.Top)>6 || Math.Abs(frame.Height-bounds.Height)>8 || frame.Width<bounds.Width*0.5) continue;
            string labels=Nearby(parent,bounds,90);
            if(hints.Cast<object>().All(h=>h is string && Clean((string)h).Length>0 && labels.Contains(Clean((string)h)))) return true;
        }
        return false;
    }
    static string SortPattern(string value) {
        switch(value.Split(' ')[0]) {
            case "selling_time": return "上架";
            case "expire_time": return "到期|剩余时间";
            case "recommd": return "综合排序|推荐排序";
            case "equip_level": return "等级";
            case "price": return "价格";
            case "collect_num": return "收藏";
            case "expt_gongji": return "攻修";
            case "expt_fangyu": return "防修";
            case "expt_fashu": return "法修";
            case "expt_kangfa": return "抗法";
            default: throw new InvalidOperationException("native-sort-semantic-mismatch");
        }
    }
    static string SearchPattern(Map t) {
        if(Text(t,"stage")!="web-server-age") return "搜索|查询";
        switch(Text(t,"age")) {
            case "3": return "3年以上";
            case "2": return "1到3年";
            case "1": return "1年(?:以)?内";
            default: throw new InvalidOperationException("invalid-server-age");
        }
    }
    static bool AllowedField(Map t) {
        var field=Text(t,"field");
        return Regex.IsMatch(field,@"^(price|level)_(min|max)\z") && Get(t,"value") is string &&
            Regex.IsMatch(Text(t,"value"),field.StartsWith("price_") ? @"^\d{0,8}(?:\.\d{1,2})?\z" : @"^\d{0,8}\z");
    }

    // Match the native hit, not a label from a different area of the web document.
    static AutomationElement Verify(Map proof, Map target, AutomationElement doc, Point point) {
        string kind=Text(target,"kind"), name=Text(target,"name");
        var area=doc.Current.BoundingRectangle;
        var hit=AutomationElement.FromPoint(point);
        var ancestors=new List<AutomationElement>();
        var current=hit;
        while(current!=null && ancestors.Count<48 && !Automation.Compare(current,doc)) {
            Require(current.Current.ControlType!=ControlType.Document,"native-page-ax-read-failed");
            ancestors.Add(current);
            current=Parent(current);
        }
        Require(current!=null && Automation.Compare(current,doc) && hit.Current.BoundingRectangle.Contains(point) &&
            hit.Current.IsEnabled && !hit.Current.IsOffscreen,"native-hit-bounds-mismatch");
        string url=Text(proof,"url");
        string page=new Uri(url).AbsolutePath;
        if(kind=="refresh-list" || kind=="return-to-list") {
            string destination=Text(target,"url");
            Require(Official(destination) && Regex.IsMatch(new Uri(destination).AbsolutePath,
                @"^/(cgi-bin/(equipquery|xyq_overall_search)\.py|web/advance/search|web/equip/list)\z"),"invalid-navigation-destination");
            if(kind=="return-to-list") {
                Require(Regex.IsMatch(page,@"^/(web/equip/[\d]+/[\w-]+|equip|cgi-bin/equip_detail\.py)\z"),"unsupported:return-source");
                return hit;
            }
            Require(destination==url,"invalid-navigation-destination");
            if(page!="/web/advance/search") return hit;
        }
        if(kind=="scroll") {
            var scroll=Child(proof,"scrollTarget");
            var toward=Child(target,"toward");
            double delta=Number(target,"deltaY");
            Require(scroll!=null && toward!=null && Math.Abs(delta)>0 && Math.Abs(delta)<=2600 &&
                Json.Serialize(toward)==Json.Serialize(Child(scroll,"semantic")) &&
                Regex.IsMatch(Text(toward,"kind"),@"^(listing-detail|detail-entry|detail-tab|detail-subtab|inspect-item|sort|next-page|jump-page|query|query-field|refresh-list)\z") &&
                Number(Child(scroll,"rect"),"height")>0 && Number(Child(scroll,"rect"),"width")>0,"native-scroll-target-unverified");
            return hit;
        }
        if(kind=="dismiss-detail-tooltip") return hit;
        var edit=ancestors.FirstOrDefault(a=>a.Current.ControlType==ControlType.Edit);
        if(kind=="inspect-item" && (Get(target,"childSkill")!=null || Text(target,"location")=="RolePetShipin"))
            Require(Regex.IsMatch(page,@"^/web/equip/|^/equip$|^/cgi-bin/equip_detail\.py$"),"native-target-semantic-mismatch");
        if(kind=="listing-detail") {
            string server=Text(target,"serverId"),eid=Text(target,"eid");
            Require(Regex.IsMatch(server,@"^\d+\z") && Regex.IsMatch(eid,@"^[\w-]+\z"),"native-target-semantic-mismatch");
            if(page=="/web/advance/search") {
                Require(RowMatches(proof,area,point,ancestors),"native-target-semantic-mismatch");
            } else {
                string href=Text(proof,"href");
                Require(Official(href) && new Uri(href).AbsolutePath=="/equip" &&
                    Regex.IsMatch(href,@"[?&]s="+Regex.Escape(server)+@"(&|$)") &&
                    Regex.IsMatch(href,@"[?&]eid="+Regex.Escape(eid)+@"(&|$)") &&
                    ancestors.Take(4).Any(a=>a.Current.ControlType==ControlType.Hyperlink && Value(a)==href),"native-target-semantic-mismatch");
            }
            return hit;
        }
        Require(ancestors.Count>0,"native-target-semantic-mismatch");
        var r=Child(proof,"rect");
        double scale=Number(Child(proof,"viewport"),"dpr");
        var expected=new Rect(area.Left+Number(r,"x")*scale,area.Top+Number(r,"y")*scale,Number(r,"width")*scale,Number(r,"height")*scale);
        expected.Inflate(4,4);
        var local=ancestors.Take(4).Where(a=>{
            var b=a.Current.BoundingRectangle;
            return b.Contains(point) && b.Width<=Math.Max(128*scale,expected.Width*1.6) &&
                b.Height<=Math.Max(64*scale,expected.Height*1.6);
        }).ToList();
        string label=String.Concat(local.Select(a=>Clean(a.Current.Name)));
        if(local.Count!=0 && String.IsNullOrEmpty(label)) label=Nearby(local.Last(),expected,12);
        if(edit!=null && (kind=="query-field" || kind=="jump-page")) {
            var fieldLabel=edit.Current.LabeledBy;
            if(fieldLabel!=null) label+=Clean(fieldLabel.Current.Name);
            // Chrome often exposes a numeric field's label as a separate sibling.
            var group=Parent(edit);
            if(group!=null) {
                Rect field=edit.Current.BoundingRectangle, box=group.Current.BoundingRectangle;
                if(box.Contains(field) && box.Width<=520*scale && box.Height<=80*scale)
                    label+=Nearby(group,box,12);
            }
        }
        Require(!Regex.IsMatch(label,@"立即购买|支付|加入购物车|下单|还价|删除"),"native-target-semantic-mismatch");
        switch(kind) {
            case "query":
            case "refresh-list":
                Require(Regex.IsMatch(label,SearchPattern(target)),"native-query-semantic-mismatch");
                break;
            case "sort":
                Require(Regex.IsMatch(label,SortPattern(Text(target,"value"))),"native-sort-semantic-mismatch");
                break;
            case "next-page": Require(label.Contains("下一页"),"native-pager-semantic-mismatch"); break;
            case "query-field":
                Require(edit!=null && AllowedField(target) && !edit.Current.IsPassword &&
                    Regex.IsMatch(label,Text(target,"field").StartsWith("price")?"价":"级"),"native-field-semantic-unverified");
                return edit;
            case "jump-page":
                long pageNumber=Integer(target,"page");
                Require(pageNumber>0 && pageNumber<=999999,"native-field-semantic-unverified");
                if(edit!=null) {
                    Require(!edit.Current.IsPassword && label.Contains("页"),"native-field-semantic-unverified");
                    return edit;
                }
                Require(local.Any(a=>Clean(a.Current.Name)==pageNumber.ToString()),"native-pager-semantic-mismatch");
                break;
            case "detail-tab":
            case "detail-subtab":
                Require(name.Length>0 && name.Length<=30 && label.Contains(Clean(name)),"native-target-semantic-mismatch");
                break;
            case "detail-entry":
            case "inspect-item":
                bool image=local.Any(a=>a.Current.ControlType==ControlType.Image && a.Current.BoundingRectangle.Contains(point));
                bool picture=kind=="detail-entry" ? Child(proof,"entryPortrait")!=null || Text(target,"section")=="child" :
                    Child(proof,"equipmentIcon")!=null || Get(target,"childSkill")!=null ||
                    Text(target,"location")=="RolePetShipin" || Text(target,"location")=="jinjie_skill_grid";
                Require((name.Length>0 && Clean(name).Length>0 && label.Contains(Clean(name))) ||
                    (picture && image),"native-target-semantic-mismatch");
                break;
            default: throw new InvalidOperationException("unsupported-native-target");
        }
        return hit;
    }

    static Packet Mouse(uint flags, int delta=0) { return new Packet { mouseFlags=flags, wheel=delta, mouseTag=marker }; }
    static Packet Move(Point pt) {
        int width=GetSystemMetrics(78), height=GetSystemMetrics(79);
        double x=pt.X-GetSystemMetrics(76),y=pt.Y-GetSystemMetrics(77);
        Require(x>=0 && y>=0 && x<width && y<height,"display-unavailable");
        Packet packet=Mouse(0xc001); // absolute position on the full virtual desktop
        packet.x=(int)((x+0.5)*65536/width); packet.y=(int)((y+0.5)*65536/height);
        return packet;
    }
    static Packet Key(ushort vk, bool up) {
        return new Packet { type=1,key=vk,keyFlags=(up?2u:0u) | (vk==37?1u:0u),keyTag=marker };
    }
    static Packet[] Chord(ushort modifier, ushort key) {
        return new[] { Key(modifier,false),Key(key,false),Key(key,true),Key(modifier,true) };
    }
    static Packet[] TypeText(string value, bool enter) {
        var sequence=new List<Packet>(Chord(17,65));
        if(value.Length==0) { sequence.Add(Key(8,false));sequence.Add(Key(8,true)); }
        foreach(char c in value) {
            sequence.Add(new Packet { type=1, scan=c, keyFlags=4, keyTag=marker });
            sequence.Add(new Packet { type=1, scan=c, keyFlags=6, keyTag=marker });
        }
        if(enter) { sequence.Add(Key(13,false)); sequence.Add(Key(13,true)); }
        return sequence.ToArray();
    }

    sealed class Dispatch {
        public Map request, plan, proof;
        public string id;
        public bool posted;
        public IntPtr hwnd;
        public long deadline;
        public AutomationElement document, address;
        public Rect frame;
        public Point pt;
        public string url;
        public void Check() {
            Authority(request,plan); Same(Child(plan,"activity"));
            Require(window==hwnd && Now<=deadline && Now>=deadline-1500,"stale-target-proof");
        }
        public void Post(Packet[] packets, bool action) {
            Require(document.Current.BoundingRectangle.Equals(frame) && MatchesPage(hwnd,document,url,ref address),"target-changed");
            lock(gate) {
                Check();
                var pixel=new Pixel {x=(int)pt.X,y=(int)pt.Y};
                Require(GetAncestor(WindowFromPoint(pixel),2)==hwnd,"native-hit-bounds-mismatch");
                if(packets[0].type==0 && (packets[0].mouseFlags & 1)==0) {
                    Pixel cursor;
                    Require(GetCursorPos(out cursor) && cursor.x==pixel.x && cursor.y==pixel.y,"native-hit-bounds-mismatch");
                }
                foreach(int k in new[] {1,2,16,17,18,91,92}) Require(GetAsyncKeyState(k)>=0,"input-stopped-or-user-preempted");
                Require(!interrupted && MonitorAlive() && GetForegroundWindow()==hwnd && Now<=deadline,"input-stopped-or-user-preempted");
                uint sent=SendInput((uint)packets.Length,packets,40);
                if(sent!=0 && (action || sent!=packets.Length)) posted=true;
                Require(sent==packets.Length,"input-not-confirmed");
            }
        }
        public void Execute() {
            var target=Child(plan,"target");
            var v=Child(proof,"viewport");
            string kind=Text(target,"kind");
            url=Text(proof,"url");
            Require(Official(url) && Yes(proof,"hit") && id==Text(proof,"actionId") &&
                Id(plan,"pageId")==Text(proof,"pageId") && Integer(plan,"pageGeneration")==Integer(proof,"pageGeneration") &&
                Json.Serialize(target)==Json.Serialize(Child(proof,"semantic")),"proof-plan-mismatch");
            deadline=checked(Integer(proof,"sampledAt")+1500);
            lock(gate) { hwnd=window; Check(); }
            document=Document(hwnd,url,ref address);
            frame=document.Current.BoundingRectangle;
            pt=MapPoint(frame,v,Child(proof,"rect"));
            var hit=Verify(proof,target,document,pt);
            if(kind=="return-to-list") {
                Post(Yes(proof,"ownedChildTab") ? Chord(17,87) : Chord(18,37),true);
                return;
            }
            if(kind=="refresh-list" && new Uri(url).AbsolutePath!="/web/advance/search") {
                Post(Chord(17,82),true); return;
            }
            bool hover=kind=="inspect-item" || kind=="dismiss-detail-tooltip";
            Post(new[] {Move(pt)},hover);
            if(hover) return;
            if(kind=="scroll") {
                double delta=Number(target,"deltaY");
                int steps=Math.Max(1, Math.Min(6,(int)Math.Round(Math.Abs(delta)/100)));
                Post(new[]{Mouse(0x800,-Math.Sign(delta)*120*steps)},true);
                return;
            }
            // A hover may have opened a popup. Never click through it.
            Require(Automation.Compare(hit,Verify(proof,target,document,pt)),"target-changed");
            Post(new[]{Mouse(2),Mouse(4)},true);
            if(kind=="query-field" || (kind=="jump-page" && hit.Current.ControlType==ControlType.Edit)) {
                Thread.Sleep(45);
                Require(Automation.Compare(hit,AutomationElement.FocusedElement) && hit.Current.HasKeyboardFocus &&
                    !hit.Current.IsPassword && hit.Current.BoundingRectangle.Contains(pt),"native-field-focus-lost");
                Post(TypeText(kind=="jump-page"?Integer(target,"page").ToString():Text(target,"value"),kind=="jump-page"),true);
            }
        }
        public void Run() {
            string error=null;
            try { Execute(); }
            catch(Exception ex) { error=Reason(ex); }
            lock(gate) {
                if(error==null) {
                    try { Check(); credited=id; } catch(Exception ex) { error=Reason(ex); }
                }
                executing=0;
                Reply(new { actionId=id, ok=error==null, error, posted,
                    scrollFromY=Get(Child(Child(proof,"scrollTarget"),"rect"),"y") ?? 0 });
                if(error!=null && posted && Text(lease,"activityId")==Text(Child(plan,"activity"),"activityId"))
                    Stop(error);
            }
        }
    }
    static string Reason(Exception ex) {
        return ex is InvalidOperationException && Regex.IsMatch(ex.Message,@"^[a-z-]+$") ? ex.Message : "native-page-ax-read-failed";
    }
    static void Handle(Map req) {
        var plan=Child(req,"plan");
        string command=Text(req,"command"), id=Text(command=="execute"?plan:req,"actionId");
        lock(gate) {
            try {
                if(command=="status") {
                    Reply(new {actionId=id,ok=true,posted=false,permissions=Permissions(),activity=new { active=active && Failure()==null }});
                } else if(command=="stop") {
                    Stop(null);
                    if(instance==Text(req,"hostInstanceEpoch")) generation=Math.Max(generation,Integer(req,"hostGeneration"));
                } else if(command=="resume") {
                    Stop(null);
                    long next=Integer(req,"hostGeneration"), epoch=Integer(req,"stopEpoch");
                    string host=Id(req,"hostInstanceEpoch");
                    Require((instance==null || instance==host) && next>generation && epoch>=stopEpoch,"invalid-native-resume-authority");
                    Require(MonitorAlive(),"input-monitor-disabled-restart-host");
                    instance=host; session=Id(req,"browserSessionEpoch"); generation=next; stopEpoch=epoch;
                    stopped=false; interrupted=false;
                    Reply(new { actionId=id,ok=true,posted=false });
                } else if(command.StartsWith("activity-")) Activity(req,command,id);
                else if(command=="execute") {
                    Require(executing==0,"stale-or-busy-local-command");
                    Authority(req,plan); Same(Child(plan,"activity"));
                    var dispatch=new Dispatch { request=req, plan=plan, proof=Child(req,"proof"), id=Id(plan,"actionId") };
                    executing=1;
                    // Keep stdin responsive to stop, EOF and invalidation even if UI Automation stalls.
                    Task.Run((Action)dispatch.Run);
                } else throw new InvalidOperationException("unsupported-native-command");
            } catch(Exception ex) {
                Stop(null);
                Reply(new { actionId=id, ok=false, error=Reason(ex), posted=false });
            }
        }
    }
    static int SelfTest() {
        Require(IntPtr.Size==8 && Marshal.SizeOf(typeof(Packet))==40,"wrong-architecture");
        Require(Official("https://xyq.cbg.163.com/web/advance/search") &&
            !Official("https://xyq.cbg.163.com.example.com/") && !Official("https://xyq.cbg.163.com/pay"),"origin-test");
        foreach(double scale in new[]{1.0,1.25,1.5,2}) {
            var point=MapPoint(new Rect(-1920,90,1000*scale,800*scale),
                new Map{{"width",1000},{"height",800},{"dpr",scale},{"scale",1}},
                new Map{{"x",20},{"y",40},{"width",40},{"height",40}});
            Require(point.X==-1920+40*scale && point.Y==90+60*scale,"coordinate-test");
        }
        Require(AllowedField(new Map{{"field","price_min"},{"value","1.25"}}) &&
            !AllowedField(new Map{{"field","other"},{"value","100"}}),"field-test");
        Require(Chord(17,87).Length==4 && TypeText("12",true).Length==10,"keyboard-test");
        var sample=Json.Deserialize<Map>("{\"target\":{\"kind\":\"query\"},\"rowHints\":[\"一\",\"二\"],\"time\":1700000000000}");
        Require(Text(Child(sample,"target"),"kind")=="query" && Get(sample,"rowHints") is System.Collections.IList &&
            Integer(sample,"time")==1700000000000L,"message-parser-test");
        Require(Failure()!=null && !active,"initially-stopped");
        bool rejected=false;
        try { Authority(new Map(),new Map()); } catch(InvalidOperationException) { rejected=true; }
        Require(rejected,"authority-test");
        return 0;
    }
    [MTAThread]
    static int Main(string[] args) {
        if(args.Length==1 && args[0]=="--self-test") return SelfTest();
        if(args.Length!=0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
        Console.SetIn(new StreamReader(Console.OpenStandardInput(),new UTF8Encoding(false)));
        Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)) { AutoFlush=true });
        if(!SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
        var listener=new System.Threading.Thread(MonitorLoop) { IsBackground=true };
        listener.SetApartmentState(ApartmentState.STA);
        listener.Start();
        if(!started.WaitOne(3500) || !MonitorAlive()) {
            Reply(new {kind="input-unavailable",error="input-monitor-startup-failed",permissions=Permissions()});
            return 1;
        }
        Reply(new {kind="input-ready",version=1});
        using(var watchdog=new System.Threading.Timer(Watchdog,null,100,100)) {
            try {
                string line;
                while((line=Console.ReadLine())!=null) {
                    if(line.Length>524288) return 1;
                    Handle(Json.Deserialize<Map>(line));
                }
            } finally { lock(gate) Stop(null); }
        }
        return 0;
    }
}
