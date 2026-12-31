using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Opc.Ua;
using Opc.Ua.Client;

namespace Scada.OpcUa;

internal sealed partial class Client
{
    private sealed record Variable(NodeId Id, BuiltInType Type, bool Readable, bool Writable, DataValue Current)
    {
        internal string? Kind => Type switch
        {
            BuiltInType.Boolean => "bool",
            BuiltInType.SByte or BuiltInType.Int16 => "int16",
            BuiltInType.Byte or BuiltInType.UInt16 => "uint16",
            BuiltInType.Int32 => "int32", BuiltInType.UInt32 => "uint32",
            BuiltInType.Int64 => "int64", BuiltInType.UInt64 => "uint64",
            BuiltInType.Float => "float32", BuiltInType.Double => "float64",
            BuiltInType.String => "string", _ => null
        };

        internal object ConvertValue(JsonElement value) => Type switch
        {
            BuiltInType.Boolean => value.GetBoolean(),
            BuiltInType.SByte => checked((sbyte)Integer(value)),
            BuiltInType.Int16 => checked((short)Integer(value)),
            BuiltInType.Byte => checked((byte)Integer(value)),
            BuiltInType.UInt16 => checked((ushort)Integer(value)),
            BuiltInType.Int32 => checked((int)Integer(value)),
            BuiltInType.UInt32 => checked((uint)Integer(value)),
            BuiltInType.Int64 => checked((long)Integer(value)),
            BuiltInType.UInt64 => checked((ulong)Integer(value)),
            BuiltInType.Float when float.IsFinite(value.GetSingle()) => value.GetSingle(),
            BuiltInType.Double when double.IsFinite(value.GetDouble()) => value.GetDouble(),
            BuiltInType.String => value.GetString()!,
            _ => throw new InvalidOperationException("不支持此写入值或类型")
        };
        private static decimal Integer(JsonElement value)
        {
            var number = value.ValueKind == JsonValueKind.String
                ? decimal.Parse(value.GetString()!, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture)
                : value.GetDecimal();
            if (number != decimal.Truncate(number)) throw new InvalidOperationException("请输入整数");
            return number;
        }
    }

    private static async Task<Dictionary<NodeId, Variable>> Read(ISession session, IEnumerable<NodeId> nodes)
    {
        var result = new Dictionary<NodeId, Variable>();
        uint[] attributes = [Attributes.DataType, Attributes.ValueRank, Attributes.UserAccessLevel, Attributes.Value];
        foreach (var chunk in nodes.Distinct().Chunk(32))
        {
            var reads = new ReadValueIdCollection();
            foreach (var id in chunk)
                foreach (var attribute in attributes)
                    reads.Add(new ReadValueId { NodeId = id, AttributeId = attribute });
            var values = (await session.ReadAsync(null, 0, TimestampsToReturn.Both, reads, default)).Results;
            for (int i = 0; i < chunk.Length; i++)
            {
                int start = i * attributes.Length;
                var current = values[start + 3];
                var type = BuiltInType.Null;
                if (values[start + 1].Value is int rank && rank == ValueRanks.Scalar &&
                    values[start].Value is NodeId dataType)
                {
                    type = TypeInfo.GetBuiltInType(dataType);
                    if (type == BuiltInType.Null) type = current.WrappedValue.TypeInfo?.BuiltInType ?? BuiltInType.Null;
                }
                byte access = values[start + 2].Value is byte mask ? mask : (byte)0;
                result[chunk[i]] = new(chunk[i], type, (access & AccessLevels.CurrentRead) != 0,
                    (access & AccessLevels.CurrentWrite) != 0, current);
            }
        }
        return result;
    }

    private async Task<object> Browse(ISession session)
    {
        var query = new BrowseDescription
        {
            NodeId = NodeId.Parse(request.NodeId), BrowseDirection = BrowseDirection.Forward,
            ReferenceTypeId = ReferenceTypeIds.HierarchicalReferences, IncludeSubtypes = true,
            NodeClassMask = (uint)(NodeClass.Object | NodeClass.Variable), ResultMask = (uint)BrowseResultMask.All
        };
        var page = (await session.BrowseAsync(null, null, 256, [query], default)).Results[0];
        var refs = new Dictionary<NodeId, ReferenceDescription>();
        int pages = 0;
        while (true)
        {
            if (StatusCode.IsBad(page.StatusCode)) throw new ServiceResultException(page.StatusCode);
            foreach (var child in page.References)
                if (child.NodeId.ServerIndex == 0 && ExpandedNodeId.ToNodeId(child.NodeId, session.NamespaceUris) is {} id)
                    refs[id] = child;
            if (page.ContinuationPoint is not { Length: > 0 } more) break;
            if (++pages > 1000 || refs.Count > 10000) throw new InvalidOperationException("目录过大，请输入子目录 NodeId");
            page = (await session.BrowseNextAsync(null, false, [more], default)).Results[0];
        }
        var variables = await Read(session, refs.Where(p => p.Value.NodeClass == NodeClass.Variable).Select(p => p.Key));
        return refs.Select(pair =>
        {
            variables.TryGetValue(pair.Key, out var v);
            return new { nodeId = pair.Key.ToString(), name = pair.Value.DisplayName.Text ?? pair.Value.BrowseName.Name,
                variable = v != null, uaType = v?.Type.ToString(), dataType = v?.Kind, writable = v?.Writable, readable = v?.Readable,
                quality = v?.Current.StatusCode.ToString(), value = v?.Kind == null ? null : v.Current.Value?.ToString() };
        }).ToList();
    }

    private static void Sample(string id, Variable variable, DataValue data)
    {
        var value = data.Value;
        bool invalid = value is null or Array ||
            value is float f && !float.IsFinite(f) || value is double d && !double.IsFinite(d) ||
            data.WrappedValue.TypeInfo?.BuiltInType != variable.Type;
        var quality = invalid || StatusCode.IsBad(data.StatusCode) ? "bad" :
            StatusCode.IsUncertain(data.StatusCode) ? "uncertain" : "good";
        if (value is ulong and > 9007199254740991UL || value is long and (< -9007199254740991L or > 9007199254740991L))
            value = System.Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture);
        DateTime? sourceTs = data.SourceTimestamp == DateTime.MinValue ? null : data.SourceTimestamp.ToUniversalTime();
        Send(new { type = "sample", id, sourceTs, value = quality == "bad" ? null : value, quality,
            message = invalid && !StatusCode.IsBad(data.StatusCode) ? "值超出范围或类型改变" : data.StatusCode.ToString() });
    }

    private async Task Subscribe(ISession session, string? pin)
    {
        var tags = request.Tags!;
        var map = await Read(session, tags.Select(t => NodeId.Parse(t.Address)));
        var writes = new Dictionary<string, Variable>();
        var interval = tags.Select(t => t.PollIntervalMs > 0 ? t.PollIntervalMs : settings.PollMs).Append(settings.PollMs).Min();
        using var sub = new Subscription(session.DefaultSubscription)
        {
            PublishingInterval = Math.Clamp(interval, 50, 1000), KeepAliveCount = 5, LifetimeCount = 60,
            PublishingEnabled = true, SequentialPublishing = true
        };
        var items = new List<(Tag Tag, Variable Node, MonitoredItem Item)>();
        foreach (var tag in tags)
        {
            var node = map[NodeId.Parse(tag.Address)];
            if (node.Kind != tag.DataType || !node.Readable)
            {
                Send(new { type = "sample", id = tag.Id, quality = "bad", message = $"类型不匹配或不可读 ({node.Type}, {node.Current.StatusCode})" });
                continue;
            }
            var item = new MonitoredItem(sub.DefaultItem)
            {
                StartNodeId = node.Id, AttributeId = Attributes.Value, QueueSize = 10, DiscardOldest = true,
                SamplingInterval = tag.PollIntervalMs > 0 ? tag.PollIntervalMs : settings.PollMs
            };
            item.Notification += (source, _) =>
            {
                foreach (var data in source.DequeueValues()) Sample(tag.Id, node, data);
            };
            sub.AddItem(item);
            items.Add((tag, node, item));
            Sample(tag.Id, node, node.Current);
        }
        session.AddSubscription(sub);
        await sub.CreateAsync();
        foreach (var (tag, node, item) in items)
        {
            if (ServiceResult.IsBad(item.Status.Error))
                Send(new { type = "sample", id = tag.Id, quality = "bad", message = item.Status.Error?.ToString() });
            else if (tag.Writable && node.Writable) writes.Add(tag.Id, node);
        }
        Send(new { type = "ready", count = items.Count(p => !ServiceResult.IsBad(p.Item.Status.Error)), interval = sub.CurrentPublishingInterval });
        var activeItems = items.Where(p => !ServiceResult.IsBad(p.Item.Status.Error)).ToDictionary(p => p.Tag.Id);
        var probes = activeItems.Values.Where(p => p.Tag.ValidityMs > 0).ToArray();
        var nextProbe = new Dictionary<string, long>();
        async Task Refresh(IEnumerable<string> ids)
        {
            foreach (var chunk in ids.Where(activeItems.ContainsKey).Chunk(64))
            {
                var reads = new ReadValueIdCollection();
                foreach (var id in chunk)
                    reads.Add(new ReadValueId { NodeId = activeItems[id].Node.Id, AttributeId = Attributes.Value });
                var result = await session.ReadAsync(null, 0, TimestampsToReturn.Both, reads, default);
                for (var i = 0; i < chunk.Length; i++)
                    Sample(chunk[i], activeItems[chunk[i]].Node, result.Results[i]);
            }
        }
        session.KeepAliveInterval = 2000;
        var input = Task.Run(Console.ReadLine);
        var tick = Task.Delay(2000);
        while (true)
        {
            await Task.WhenAny(input, tick);
            if (pin != null)
            {
                using var active = X509CertificateLoader.LoadCertificateFromFile(TrustFile);
                if (pin != Fingerprint(active)) throw new InvalidOperationException("服务器证书已变更");
            }
            if (tick.IsCompleted)
            {
                if (!session.Connected || session.KeepAliveStopped || sub.PublishingStopped || !sub.Created)
                    throw new InvalidOperationException("OPC UA 会话或订阅已中断");
                await session.ReadValueAsync(VariableIds.Server_ServerStatus_State);
                // A quiet, healthy subscription may not publish unchanged values.
                // Only points with an explicit expiry need independent value checks.
                var now = Environment.TickCount64;
                var due = probes.Where(p => now >= nextProbe.GetValueOrDefault(p.Tag.Id)).ToArray();
                await Refresh(due.Select(p => p.Tag.Id));
                foreach (var p in due) nextProbe[p.Tag.Id] = now + p.Tag.ValidityMs / 2;
                Send(new { type = "heartbeat" });
                tick = Task.Delay(2000);
            }
            if (!input.IsCompleted) continue;
            var line = await input;
            if (line == null) return;
            var command = JsonSerializer.Deserialize<Command>(line, Json)!;
            try
            {
                if (!writes.TryGetValue(command.Id, out var node)) throw new InvalidOperationException("节点未授权写入");
                var value = new WriteValue { NodeId = node.Id, AttributeId = Attributes.Value,
                    Value = new DataValue(new Variant(node.ConvertValue(command.Value))) };
                var status = (await session.WriteAsync(null, [value], default)).Results[0];
                if (!StatusCode.IsGood(status)) throw new ServiceResultException(status);
                Send(new { type = "ack", ok = true });
            }
            catch (Exception ex)
            {
                Send(new { type = "ack", ok = false, message = ex.Message });
                input = Task.Run(Console.ReadLine);
                continue;
            }
            if (activeItems[command.Id].Tag.FeedbackId is { } feedback) await Refresh([feedback]);
            input = Task.Run(Console.ReadLine);
        }
    }
}
