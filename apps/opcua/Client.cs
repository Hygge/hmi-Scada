using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Opc.Ua;
using Opc.Ua.Client;
using Opc.Ua.Configuration;

namespace Scada.OpcUa;

internal sealed record Settings(string Endpoint, string SecurityMode, string SecurityPolicy,
    string Identity, string Username = "", int PollMs = 500);

internal sealed record Tag(string Id, string Address, string DataType, int PollIntervalMs, bool Writable, int ValidityMs = 0, string? FeedbackId = null);
internal sealed record Request(string Op, string Root, string DeviceId, Settings Config,
    string NodeId = "i=85", string Fingerprint = "", string Password = "", Tag[]? Tags = null);
internal sealed record Command(string Id, JsonElement Value);

internal sealed partial class Client(Request request)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly ITelemetryContext Telemetry = DefaultTelemetry.Create(_ => {});
    private readonly Settings settings = request.Config;
    private readonly string path = Path.Combine(request.Root, Hash(request.DeviceId));
    private string TrustFile => Path.Combine(path, "trusted", "certs", "peer.der");
    private string SecretFile => Path.Combine(path, "credential.bin");
    private static string Hash(string id) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)));
    private static string Fingerprint(X509Certificate2 cert) => cert.GetCertHashString(HashAlgorithmName.SHA256);
    private static void Send(object data) => Console.WriteLine(JsonSerializer.Serialize(data, Json));

    internal static async Task Main()
    {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            var request = JsonSerializer.Deserialize<Request>(Console.ReadLine()!, Json)!;
            var data = await new Client(request).Execute();
            Send(new { type = "result", data });
        }
        catch (Exception ex)
        {
            var message = ex is ServiceResultException ua ? $"{ua.StatusCode}: {ua.Message}" : ex.Message;
            Send(new { type = "error", message });
        }
    }

    private static object? Describe(X509Certificate2? cert) => cert == null ? null :
        new { cert.Subject, cert.Issuer, expires = cert.NotAfter.ToUniversalTime(), fingerprint = Fingerprint(cert) };

    private static X509Certificate2? Certificate(EndpointDescription endpoint) =>
        endpoint.ServerCertificate is { Length: > 0 } raw ? X509CertificateLoader.LoadCertificate(raw) : null;

    private static void Save(string file, byte[] bytes)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var tmp = file + Guid.NewGuid().ToString("N");
        File.WriteAllBytes(tmp, bytes);
        File.Move(tmp, file, true);
    }

    private async Task<ApplicationConfiguration> Configure()
    {
        Directory.CreateDirectory(path);
        var name = "SCADA UA " + Hash(path)[..12];
        var config = new ApplicationConfiguration(Telemetry)
        {
            ApplicationName = name,
            ApplicationType = ApplicationType.Client,
            ApplicationUri = $"urn:{Utils.GetHostName()}:{name.Replace(" ", "")}",
            SecurityConfiguration = new SecurityConfiguration
            {
                ApplicationCertificate = new CertificateIdentifier
                {
                    StoreType = "Directory", StorePath = Path.Combine(path, "own"), SubjectName = "CN=" + name
                },
                TrustedPeerCertificates = new CertificateTrustList { StoreType = "Directory", StorePath = Path.Combine(path, "trusted") },
                TrustedIssuerCertificates = new CertificateTrustList { StoreType = "Directory", StorePath = Path.Combine(path, "issuers") },
                RejectedCertificateStore = new CertificateStoreIdentifier { StoreType = "Directory", StorePath = Path.Combine(path, "rejected") },
                AutoAcceptUntrustedCertificates = false,
                AddAppCertToTrustedStore = false,
                RejectSHA1SignedCertificates = true,
                MinimumCertificateKeySize = 2048
            },
            TransportQuotas = new TransportQuotas { OperationTimeout = 5000, MaxMessageSize = 8388608 },
            ClientConfiguration = new ClientConfiguration { DefaultSessionTimeout = 30000 }
        };
        // Serialise first-time certificate generation across independent sessions.
        FileStream? lease = null;
        for (var attempt = 0; lease == null; attempt++)
        {
            try { lease = File.Open(Path.Combine(path, "init.lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None); }
            catch (IOException) when (attempt < 80) { await Task.Delay(100); }
        }
        using (lease)
        {
            await config.ValidateAsync(ApplicationType.Client);
            var app = new ApplicationInstance(config, Telemetry);
            if (!await app.CheckApplicationInstanceCertificatesAsync(false, null))
                throw new InvalidOperationException("客户端证书不可用");
        }
        return config;
    }

    private byte[] Binding(X509Certificate2 peer) => JsonSerializer.SerializeToUtf8Bytes(new[]
        { path, settings.Endpoint, settings.SecurityMode, settings.SecurityPolicy, settings.Username, Fingerprint(peer) });

    private async Task<object?> Execute()
    {
        var config = await Configure();
        using var trusted = File.Exists(TrustFile) ? X509CertificateLoader.LoadCertificateFromFile(TrustFile) : null;
        if (request.Op == "revoke")
        {
            if (trusted == null || Fingerprint(trusted) != request.Fingerprint)
                throw new InvalidOperationException("受信任的证书已变更，请刷新");
            File.Delete(TrustFile);
            File.Delete(SecretFile);
            return true;
        }
        if (request.Op == "forget") { File.Delete(SecretFile); return true; }
        if (request.Op == "certificates")
        {
            var own = config.SecurityConfiguration.ApplicationCertificate.Certificate;
            return new { client = Describe(own), der = Convert.ToBase64String(own.RawData), trusted = Describe(trusted), saved = File.Exists(SecretFile) };
        }

        var uri = new Uri(settings.Endpoint);
        var options = EndpointConfiguration.Create(config);
        using var discovery = await DiscoveryClient.CreateAsync(config, uri, options);
        if (request.Op == "discover")
        {
            var servers = new List<string>();
            try
            {
                var apps = await discovery.FindServersAsync(null);
                servers.AddRange(apps.SelectMany(a => a.DiscoveryUrls).Where(u => u.StartsWith("opc.tcp://")).Distinct());
            }
            catch (ServiceResultException) { /* Some embedded servers expose only GetEndpoints. */ }
            EndpointDescriptionCollection endpoints;
            try { endpoints = await discovery.GetEndpointsAsync(null); }
            catch (ServiceResultException) when (servers.Count > 0) { endpoints = []; }
            return new { servers, endpoints = endpoints.Where(e => e.EndpointUrl.StartsWith("opc.tcp://")).Select(e =>
            {
                using var cert = Certificate(e);
                return new { url = e.EndpointUrl, name = e.Server.ApplicationName.Text, securityMode = e.SecurityMode.ToString(),
                    securityPolicy = e.SecurityPolicyUri.Split('#').Last(), identities = e.UserIdentityTokens.Select(t => t.TokenType.ToString()).Distinct(),
                    certificate = Describe(cert) };
            }).ToList() };
        }

        var list = await discovery.GetEndpointsAsync(null);
        var endpoint = list.FirstOrDefault(e => e.EndpointUrl.StartsWith("opc.tcp://") &&
            e.SecurityMode.ToString() == settings.SecurityMode && e.SecurityPolicyUri == "http://opcfoundation.org/UA/SecurityPolicy#" + settings.SecurityPolicy)
            ?? throw new InvalidOperationException("服务器不支持指定的安全模式或策略，请重新发现端点");
        using var peer = Certificate(endpoint);
        bool secure = endpoint.SecurityMode != MessageSecurityMode.None;
        if (request.Op == "trust")
        {
            if (!secure || peer == null || Fingerprint(peer) != request.Fingerprint)
                throw new InvalidOperationException("证书指纹不匹配，请重新发现并核对证书");
            if (trusted != null && Fingerprint(trusted) != request.Fingerprint)
                throw new InvalidOperationException("请先撤销旧证书，再信任新证书");
            Save(TrustFile, peer.RawData);
            return true;
        }
        if (secure && (peer == null || trusted == null || Fingerprint(peer) != Fingerprint(trusted)))
            throw new InvalidOperationException("服务器证书未信任或已更换，请核对 SHA-256 指纹");
        if (!endpoint.UserIdentityTokens.Any(t => t.TokenType.ToString() == settings.Identity))
            throw new InvalidOperationException("端点不支持当前身份认证方式");
        IUserIdentity identity = new UserIdentity();
        if (settings.Identity == "UserName")
        {
            if (!OperatingSystem.IsWindows() || endpoint.SecurityMode != MessageSecurityMode.SignAndEncrypt)
                throw new InvalidOperationException("用户名认证需要 Windows 和签名加密通道");
            if (request.Op == "credentials")
            {
                Save(SecretFile, ProtectedData.Protect(Encoding.UTF8.GetBytes(request.Password), Binding(peer!), DataProtectionScope.CurrentUser));
                return true;
            }
            try
            {
                var password = ProtectedData.Unprotect(File.ReadAllBytes(SecretFile), Binding(peer!), DataProtectionScope.CurrentUser);
                identity = new UserIdentity(settings.Username, password);
            }
            catch (Exception ex) when (ex is IOException or CryptographicException)
            {
                throw new InvalidOperationException("请在当前采集主机重新保存此端点和用户名的密码");
            }
        }
        else if (request.Op == "credentials") throw new InvalidOperationException("请选择用户名认证");

        endpoint.EndpointUrl = settings.Endpoint;
        var configured = new ConfiguredEndpoint(null, endpoint, options);
        using var session = await new DefaultSessionFactory(Telemetry).CreateAsync(config, configured,
            false, secure, config.ApplicationName, 30000, identity, null, default);
        try
        {
            if (request.Op == "browse") return await Browse(session);
            if (request.Op == "test") return new { session.SessionName };
            if (request.Op == "subscribe") await Subscribe(session, secure ? Fingerprint(peer!) : null);
            return true;
        }
        finally { await session.CloseAsync(default); }
    }
}
