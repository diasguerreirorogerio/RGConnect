using System;
using System.Collections;
using System.Collections.Generic;
using System.Web.Script.Serialization;

namespace RGConnectTray
{
    /// <summary>Acesso tolerante a JSON genérico (Dictionary/ArrayList do JavaScriptSerializer).</summary>
    public static class Json
    {
        static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };

        public static Dictionary<string, object> Parse(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return new Dictionary<string, object>();
            return Serializer.Deserialize<Dictionary<string, object>>(text) ?? new Dictionary<string, object>();
        }

        public static string Serialize(object o)
        {
            return Serializer.Serialize(o);
        }

        public static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v as Dictionary<string, object>;
            return null;
        }

        public static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture);
            return "";
        }

        public static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v is bool && (bool)v;
        }

        public static long Long(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null || v is bool || v is string) return 0;
            try { return Convert.ToInt64(v, System.Globalization.CultureInfo.InvariantCulture); }
            catch (Exception) { return 0; }
        }

        public static List<string> StrList(Dictionary<string, object> d, string key)
        {
            var list = new List<string>();
            object v;
            if (d != null && d.TryGetValue(key, out v))
            {
                var arr = v as IEnumerable;
                if (arr != null && !(v is string))
                    foreach (var x in arr) if (x != null) list.Add(x.ToString());
            }
            return list;
        }
    }
}
